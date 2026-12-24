"""In-process pub/sub hub + Server-Sent Events stream for live Event Hub updates.

Mutating endpoints publish small typed notices AFTER their transaction commits:

    order.created       {transaction_id, tenant_event_id}
    order.voided        {transaction_id, tenant_event_id}
    order.claimed       {transaction_id, tenant_event_id, order_id, booth_id,
                         visitor_username, claimed_at}
    order.claim_revoked {transaction_id, tenant_event_id, order_id, booth_id}
    bounty.triggered    {transaction_id, tenant_event_id}
    bounty.updated      {tenant_event_ids}
    meetup.created      {message_id, message_type}
    meetup.closed       {message_id}
    meetup.updated      {message_id}
    meetup.deleted      {message_id}

Payloads carry IDs only, never amounts: subscribers refetch through the normal
privacy-aware endpoints. The one name included is order.claimed's
visitor_username (public leaderboard handle) so the booth can spot a sniped
Claim QR immediately; routers/live.py removes it for everyone but that booth
and organizers.

The hub lives in one process. Multi-worker deployments need a shared broker
(e.g. PostgreSQL LISTEN/NOTIFY or Redis) behind the same interface.
"""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from psycopg import Connection, pq

logger = logging.getLogger("rallypos.live")

HEARTBEAT_SECONDS = 15.0
RECHECK_SECONDS = 60.0
SUBSCRIBER_QUEUE_SIZE = 256
SSE_RETRY_MS = 3000
SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
}
HEARTBEAT_FRAME = ": keep-alive\n\n"

LIVE_EVENT_TYPES = frozenset(
    {
        "order.created",
        "order.voided",
        "order.claimed",
        "order.claim_revoked",
        "bounty.triggered",
        "bounty.updated",
        "meetup.created",
        "meetup.closed",
        "meetup.updated",
        "meetup.deleted",
    }
)


@dataclass(frozen=True)
class LiveEvent:
    id: str
    type: str
    event_id: str
    at: str
    data: dict[str, Any]

    def to_payload(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "type": self.type,
            "event_id": self.event_id,
            "at": self.at,
            **self.data,
        }


@dataclass(eq=False)
class Subscription:
    event_id: str
    loop: asyncio.AbstractEventLoop
    owner: str = ""  # account id
    queue: asyncio.Queue[LiveEvent] = field(
        default_factory=lambda: asyncio.Queue(SUBSCRIBER_QUEUE_SIZE)
    )


def _event_key(event_id: Any) -> str:
    """Canonical lowercase UUID when valid, otherwise stringified value."""
    try:
        return str(uuid.UUID(str(event_id)))
    except ValueError:
        return str(event_id)


def _offer(sub: Subscription, event: LiveEvent) -> None:
    """Runs on the subscriber's loop; slow clients drop their oldest notice."""
    if sub.queue.full():
        try:
            sub.queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    sub.queue.put_nowait(event)


class LiveEventHub:
    def __init__(self) -> None:
        self._subs: dict[str, set[Subscription]] = {}
        self._lock = threading.Lock()

    def subscribe(self, event_id: str, owner: str = "") -> Subscription:
        """Must be called from the asyncio loop that will consume the queue."""
        sub = Subscription(event_id=_event_key(event_id), loop=asyncio.get_running_loop(), owner=owner)
        with self._lock:
            self._subs.setdefault(sub.event_id, set()).add(sub)
        return sub

    def unsubscribe(self, sub: Subscription) -> None:
        with self._lock:
            subs = self._subs.get(sub.event_id)
            if subs is None:
                return
            subs.discard(sub)
            if not subs:
                del self._subs[sub.event_id]

    def owner_count(self, owner: str) -> int:
        """Open streams of one account."""
        with self._lock:
            return sum(sub.owner == owner for subs in self._subs.values() for sub in subs)

    def subscriber_count(self, event_id: str | None = None) -> int:
        with self._lock:
            if event_id is not None:
                return len(self._subs.get(_event_key(event_id), ()))
            return sum(len(s) for s in self._subs.values())

    def publish(
        self,
        event_id: str,
        event_type: str,
        data: dict[str, Any] | None = None,
    ) -> LiveEvent:
        """Thread-safe: callable from sync threadpool handlers and async code."""
        if event_type not in LIVE_EVENT_TYPES:
            raise ValueError(f"Unknown live event type: {event_type}")
        key = _event_key(event_id)
        event = LiveEvent(
            id=uuid.uuid4().hex,
            type=event_type,
            event_id=key,
            at=datetime.now(timezone.utc).isoformat(),
            data=dict(data or {}),
        )
        with self._lock:
            targets = list(self._subs.get(key, ()))
        for sub in targets:
            try:
                sub.loop.call_soon_threadsafe(_offer, sub, event)
            except RuntimeError:
                self.unsubscribe(sub)
        return event


hub = LiveEventHub()


def format_sse(event: LiveEvent) -> str:
    data = json.dumps(event.to_payload(), separators=(",", ":"), default=str)
    return f"id: {event.id}\nevent: {event.type}\ndata: {data}\n\n"


async def sse_stream(
    event_id: str,
    *,
    is_disconnected: Callable[[], Awaitable[bool]],
    live_hub: LiveEventHub = hub,
    heartbeat_seconds: float = HEARTBEAT_SECONDS,
    still_allowed: Callable[[], Awaitable[bool]] | None = None,
    recheck_seconds: float = RECHECK_SECONDS,
    redact: Callable[[LiveEvent], LiveEvent] | None = None,
    owner: str = "",
) -> AsyncIterator[str]:
    """Yield SSE frames for one subscriber and always unsubscribe on exit.

    still_allowed is asked again every recheck_seconds: a stream outlives the
    request that authorized it, so a sign-out or expiry has to end it too.
    """
    sub = live_hub.subscribe(event_id, owner)
    next_check = time.monotonic() + recheck_seconds
    try:
        yield f"retry: {SSE_RETRY_MS}\n: connected\n\n"
        while True:
            if await is_disconnected():
                break
            if still_allowed is not None and time.monotonic() >= next_check:
                if not await still_allowed():
                    break
                next_check = time.monotonic() + recheck_seconds
            try:
                event = await asyncio.wait_for(sub.queue.get(), timeout=heartbeat_seconds)
            except asyncio.TimeoutError:
                yield HEARTBEAT_FRAME
                continue
            yield format_sse(redact(event) if redact else event)
    finally:
        live_hub.unsubscribe(sub)


def commit_and_publish(
    conn: Connection[Any] | None,
    event_id: Any,
    notices: Iterable[tuple[str, dict[str, Any]]],
) -> None:
    """Commit the request's transaction, then broadcast notices.

    Commit failures propagate; broadcast failures are logged only.
    """
    notice_list = list(notices)
    if not notice_list:
        return
    try:
        info = getattr(conn, "info", None)
        if info is not None and info.transaction_status == pq.TransactionStatus.INTRANS:
            conn.commit()
    except Exception:
        logger.exception("Commit before live broadcast failed; skipping broadcast.")
        raise

    for event_type, data in notice_list:
        try:
            hub.publish(event_id, event_type, data)
        except Exception:
            logger.exception("Live broadcast %s failed.", event_type)