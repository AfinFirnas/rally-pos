"""GET /api/events/{event_id}/stream: Server-Sent Events for one Event Hub.

Auth uses the standard `Authorization: Bearer <token>` header via fetch()
instead of EventSource query params, keeping tokens out of URLs and logs.
The pooled DB connection is released immediately after auth so open streams
never pin pool capacity. The session is checked again every minute, so signing
out or an expired token also ends the streams it opened.
"""

from __future__ import annotations

import dataclasses
import uuid
from contextlib import ExitStack
from dataclasses import dataclass

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials

from ..database import pool
from ..events.repo import event_not_found, require_event
from ..identity.cashier import cashier_scope, require_event_in_scope
from ..identity.dependencies import bearer_scheme
from ..identity.roles import is_organizer
from ..identity.tokens import authenticate_token
from ..live_events import SSE_HEADERS, LiveEvent, hub, sse_stream

router = APIRouter(tags=["live"])

_DB_ACQUIRE_TIMEOUT_SECONDS = 10.0

# Open streams per account in this process: a phone, a till and a few tabs.
MAX_STREAMS_PER_USER = 10


@dataclass(frozen=True)
class StreamViewer:
    user_id: str
    organizer: bool = False
    booth_ids: frozenset[str] = frozenset()

    def redact(self, event: LiveEvent) -> LiveEvent:
        """Who claimed an order is only for the booth that sold it."""
        if (
            "visitor_username" not in event.data
            or self.organizer
            or str(event.data.get("tenant_event_id")) in self.booth_ids
        ):
            return event
        data = {k: v for k, v in event.data.items() if k != "visitor_username"}
        return dataclasses.replace(event, data=data)


def canonical_event_id(raw: str) -> str:
    """Normalize event UUID spelling so subscribers and publishers match."""
    try:
        return str(uuid.UUID(raw))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc


def _authorize_stream(token: str, event_id: str) -> StreamViewer:
    with ExitStack() as stack:
        try:
            conn = stack.enter_context(pool.connection(timeout=_DB_ACQUIRE_TIMEOUT_SECONDS))
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Database connection unavailable.",
            ) from exc

        user = authenticate_token(conn, token, allow_cashier=True)
        require_event_in_scope(user, event_id)
        with conn.cursor() as cur:
            event = require_event(cur, event_id)
            cur.execute(
                """
                SELECT te.id FROM public.tenant_events te
                JOIN public.tenants t ON t.id = te.tenant_id
                WHERE te.event_id = %s AND t.owner_user_id = %s
                """,
                (event_id, user["id"]),
            )
            booths = cur.fetchall()
        if event["status"] == "draft" and not is_organizer(user) and not booths:
            raise event_not_found()
        cashier = cashier_scope(user)
        return StreamViewer(
            user_id=str(user["id"]),
            organizer=is_organizer(user),
            booth_ids=frozenset([cashier.booth_id] if cashier else [str(b["id"]) for b in booths]),
        )


@router.get("/api/events/{event_id}/stream")
async def stream_event_updates(
    event_id: str,
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> StreamingResponse:
    """Stream live notices for one event (order.*, meetup.*, bounty.*) with 15s keep-alives."""
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please provide a Bearer token.",
        )
    canonical_id = canonical_event_id(event_id)
    token = credentials.credentials
    viewer = await run_in_threadpool(_authorize_stream, token, canonical_id)
    if hub.owner_count(viewer.user_id) >= MAX_STREAMS_PER_USER:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many open live connections. Close another RallyPOS tab and try again.",
        )

    async def still_allowed() -> bool:
        try:
            await run_in_threadpool(_authorize_stream, token, canonical_id)
        except HTTPException as exc:
            # A busy database is not a sign-out.
            return exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
        return True

    return StreamingResponse(
        sse_stream(
            canonical_id,
            is_disconnected=request.is_disconnected,
            still_allowed=still_allowed,
            redact=viewer.redact,
            owner=viewer.user_id,
        ),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )