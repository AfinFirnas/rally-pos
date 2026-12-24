"""Phase 9 backend hardening: pure-Python tests (no database needed).

Covers the void PIN limiter + constant-time comparison, the SSE hub/stream
(heartbeat, event frames, no leaked subscribers), idempotency key helpers,
ledger cursors, and Visitor/Tenant error-copy parity with Demo Mode.
"""

from __future__ import annotations

import asyncio
import hmac
import re
import sys
import threading
from pathlib import Path
from unittest import mock

import pytest
from fastapi import HTTPException

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.sales import void_pin  # noqa: E402
from app.idempotency import (  # noqa: E402
    KEY_INVALID_MESSAGE,
    normalize_idempotency_key,
    request_fingerprint,
)
from app.sales.ledger_page import INVALID_CURSOR_MESSAGE, decode_cursor, encode_cursor  # noqa: E402
from app.live_events import (  # noqa: E402
    HEARTBEAT_FRAME,
    SSE_HEADERS,
    LiveEventHub,
    format_sse,
    sse_stream,
)
from app.sales.void_pin import (  # noqa: E402
    INVALID_VOID_PIN_MESSAGE,
    SlidingWindowLimiter,
    void_pin_locked_message,
    void_pin_matches,
)

EVENT_ID = "10000000-0000-4000-8000-000000000002"
FRONTEND_SRC = BACKEND_DIR.parent / "frontend" / "src"
# Demo Mode sources that raise the mirrored errors.
FRONTEND_DEMO_SOURCES = [
    FRONTEND_SRC / "services" / "apiClient.ts",
    # Demo Mode code of each cleaned-up domain lives in its feature folder.
    *sorted(p for p in (FRONTEND_SRC / "features").rglob("*.ts") if not p.name.endswith(".test.ts")),
]


# ============================================================================
# Void PIN: constant-time comparison + sliding-window limiter
# ============================================================================


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_void_pin_matches_uses_hmac_compare_digest() -> None:
    with mock.patch.object(void_pin.hmac, "compare_digest", wraps=hmac.compare_digest) as spy:
        assert void_pin_matches("123456", "123456") is True
        assert void_pin_matches("123457", "123456") is False
        assert void_pin_matches("", "123456") is False
    assert spy.call_count == 3
    # Compared as bytes, so non-ASCII input cannot raise TypeError.
    assert all(isinstance(arg, bytes) for call in spy.call_args_list for arg in call.args)
    assert void_pin_matches("１２３４５６", "123456") is False


def test_limiter_blocks_after_five_failures_within_window() -> None:
    clock = FakeClock()
    limiter = SlidingWindowLimiter(max_failures=5, window_seconds=60, clock=clock)
    for _ in range(4):
        limiter.record_failure("user-a")
        assert limiter.retry_after("user-a") is None
    limiter.record_failure("user-a")
    assert limiter.retry_after("user-a") == 60
    # Other users are unaffected.
    assert limiter.retry_after("user-b") is None


def test_limiter_window_slides() -> None:
    clock = FakeClock()
    limiter = SlidingWindowLimiter(max_failures=5, window_seconds=60, clock=clock)
    for i in range(5):
        clock.now = 1000.0 + i * 10  # failures at t=0,10,20,30,40
        limiter.record_failure("u")
    clock.now = 1045.0
    assert limiter.retry_after("u") == 15  # oldest failure leaves at t=60
    clock.now = 1060.0
    assert limiter.retry_after("u") is None  # only 4 failures left in the window
    limiter.record_failure("u")
    assert limiter.retry_after("u") == 10  # t=10 failure leaves at t=70


def test_limiter_reset_clears_user() -> None:
    limiter = SlidingWindowLimiter(max_failures=1, window_seconds=60, clock=FakeClock())
    limiter.record_failure("u")
    assert limiter.retry_after("u") is not None
    limiter.reset("u")
    assert limiter.retry_after("u") is None


def test_void_pin_messages() -> None:
    assert INVALID_VOID_PIN_MESSAGE == "INVALID_VOID_PIN: Invalid Organizer Admin PIN."
    assert void_pin_locked_message(42) == (
        "VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in 42 seconds."
    )
    assert void_pin_locked_message(1).endswith("Try again in 1 second.")


# ============================================================================
# SSE hub + stream
# ============================================================================


async def _collect_stream_frames(hub: LiveEventHub) -> tuple[list[str], int, int]:
    disconnected = asyncio.Event()

    async def is_disconnected() -> bool:
        return disconnected.is_set()

    stream = sse_stream(EVENT_ID, is_disconnected=is_disconnected, live_hub=hub, heartbeat_seconds=0.05)
    frames = [await stream.__anext__()]  # retry + connected comment
    during = hub.subscriber_count(EVENT_ID)

    frames.append(await stream.__anext__())  # no events yet -> heartbeat

    # Publish from another thread, exactly like a sync (threadpool) route does.
    publisher = threading.Thread(
        target=hub.publish,
        args=(EVENT_ID.upper(), "order.created", {"transaction_id": "tx-1", "tenant_event_id": "te-1"}),
    )
    publisher.start()
    publisher.join()
    frames.append(await stream.__anext__())

    disconnected.set()
    with pytest.raises(StopAsyncIteration):
        await stream.__anext__()
    return frames, during, hub.subscriber_count()


def test_sse_stream_emits_heartbeat_and_events_then_unsubscribes() -> None:
    hub = LiveEventHub()
    frames, during, after = asyncio.run(_collect_stream_frames(hub))

    assert frames[0].startswith("retry: 3000\n")
    assert frames[0].endswith("\n\n")
    assert frames[1] == HEARTBEAT_FRAME == ": keep-alive\n\n"
    assert frames[2].startswith("id: ")
    assert "\nevent: order.created\n" in frames[2]
    assert '"transaction_id":"tx-1"' in frames[2]
    # Publisher used an upper-case UUID: keys are canonicalized, so it still arrived.
    assert f'"event_id":"{EVENT_ID}"' in frames[2]
    assert frames[2].endswith("\n\n")
    assert during == 1
    assert after == 0


def test_sse_stream_cancellation_does_not_leak_subscribers() -> None:
    hub = LiveEventHub()

    async def scenario() -> tuple[int, int]:
        async def never_disconnected() -> bool:
            return False

        stream = sse_stream(EVENT_ID, is_disconnected=never_disconnected, live_hub=hub, heartbeat_seconds=30)
        await stream.__anext__()
        task = asyncio.ensure_future(stream.__anext__())  # parked in queue.get()
        await asyncio.sleep(0.01)
        during = hub.subscriber_count(EVENT_ID)
        task.cancel()  # what Starlette does when the client goes away
        with pytest.raises(asyncio.CancelledError):
            await task
        await stream.aclose()
        return during, hub.subscriber_count()

    during, after = asyncio.run(scenario())
    assert during == 1
    assert after == 0


def test_publish_without_subscribers_and_unknown_type() -> None:
    hub = LiveEventHub()
    event = hub.publish(EVENT_ID, "meetup.created", {"message_id": "m-1"})
    assert event.type == "meetup.created"
    assert event.to_payload()["message_id"] == "m-1"
    with pytest.raises(ValueError):
        hub.publish(EVENT_ID, "order.exploded", {})


def test_slow_subscriber_drops_oldest_instead_of_blocking() -> None:
    hub = LiveEventHub()

    async def scenario() -> list[str]:
        sub = hub.subscribe(EVENT_ID)
        for i in range(sub.queue.maxsize + 5):
            hub.publish(EVENT_ID, "order.created", {"transaction_id": f"tx-{i}"})
        await asyncio.sleep(0)  # let call_soon_threadsafe callbacks run
        drained = []
        while not sub.queue.empty():
            drained.append(sub.queue.get_nowait().data["transaction_id"])
        hub.unsubscribe(sub)
        return drained

    drained = asyncio.run(scenario())
    assert len(drained) == 256
    assert drained[0] == "tx-5"
    assert drained[-1] == "tx-260"


def test_format_sse_is_single_line_json() -> None:
    hub = LiveEventHub()
    event = hub.publish(EVENT_ID, "meetup.closed", {"message_id": "line\nbreak"})
    frame = format_sse(event)
    data_lines = [line for line in frame.split("\n") if line.startswith("data: ")]
    assert len(data_lines) == 1  # newlines inside values are JSON-escaped
    assert frame.count("\n\n") == 1


def test_stream_route_sets_proxy_safe_headers() -> None:
    from fastapi.security import HTTPAuthorizationCredentials

    from app.routers import live

    class FakeRequest:
        async def is_disconnected(self) -> bool:
            return True

    async def scenario():
        with mock.patch.object(live, "_authorize_stream", return_value=live.StreamViewer("u")) as auth:
            response = await live.stream_event_updates(
                EVENT_ID.upper(),
                FakeRequest(),
                HTTPAuthorizationCredentials(scheme="Bearer", credentials="token-abc"),
            )
        first = await response.body_iterator.__anext__()
        rest = [frame async for frame in response.body_iterator]
        return response, auth, first, rest

    response, auth, first, rest = asyncio.run(scenario())
    assert response.media_type == "text/event-stream"
    for name, value in SSE_HEADERS.items():
        assert response.headers[name.lower()] == value
    assert SSE_HEADERS == {"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"}
    # Event id canonicalized before auth and subscription.
    auth.assert_called_once_with("token-abc", EVENT_ID)
    assert first.startswith("retry: ")
    assert rest == []  # client already disconnected -> stream ends


def test_stream_route_requires_bearer_token() -> None:
    from app.routers import live

    class FakeRequest:
        async def is_disconnected(self) -> bool:
            return True

    with pytest.raises(HTTPException) as exc:
        asyncio.run(live.stream_event_updates(EVENT_ID, FakeRequest(), None))
    assert exc.value.status_code == 401


# ============================================================================
# Idempotency helpers
# ============================================================================


def test_normalize_idempotency_key() -> None:
    assert normalize_idempotency_key(None) is None
    assert normalize_idempotency_key("   ") is None
    assert normalize_idempotency_key(" 0f8c-key ") == "0f8c-key"
    for bad in ("has space", "x" * 256, "tab\tkey", "ünicode"):
        with pytest.raises(HTTPException) as exc:
            normalize_idempotency_key(bad)
        assert exc.value.status_code == 400
        assert exc.value.detail == KEY_INVALID_MESSAGE


def test_request_fingerprint_is_canonical() -> None:
    a = {"b": 1, "a": [1, 2], "c": {"y": 2, "x": 1}}
    b = {"c": {"x": 1, "y": 2}, "a": [1, 2], "b": 1}
    assert request_fingerprint(a) == request_fingerprint(b)
    assert len(request_fingerprint(a)) == 64
    assert request_fingerprint(a) != request_fingerprint({**a, "b": 2})


# ============================================================================
# Ledger cursor
# ============================================================================


def test_ledger_cursor_round_trip_and_rejects_garbage() -> None:
    from datetime import datetime, timezone

    at = datetime(2026, 12, 1, 12, 30, 15, 123456, tzinfo=timezone.utc)
    cursor = encode_cursor(at, "AAAAAAAA-0000-4000-8000-000000000001")
    assert "=" not in cursor
    decoded_at, decoded_id = decode_cursor(cursor)
    assert decoded_at == at
    assert decoded_id == "aaaaaaaa-0000-4000-8000-000000000001"

    for bad in ("not-base64!!", encode_cursor(at, "x")[:-3], "e30"):
        with pytest.raises(HTTPException) as exc:
            decode_cursor(bad)
        assert exc.value.status_code == 400
        assert exc.value.detail == INVALID_CURSOR_MESSAGE


# ============================================================================
# Visitor / Tenant error copy (backend <-> Demo Mode parity)
# ============================================================================


def test_role_guard_copy_uses_tenant() -> None:
    from app.identity.dependencies import require_booth

    with pytest.raises(HTTPException) as exc:
        require_booth({"id": "u", "roles": ["buyer"]})
    assert exc.value.detail == "Tenant booth access required. Unlock a booth first."


def test_visitor_qr_message() -> None:
    from app.sales.checkout import visitor_qr_not_registered

    assert visitor_qr_not_registered("EV-ABC123") == 'Visitor QR "EV-ABC123" is not registered in this event.'


USER_FACING_LITERAL = re.compile(r"""detail\s*=\s*f?(["'])(?P<text>.*?)\1""")


def test_no_buyer_or_merchant_wording_in_http_error_details() -> None:
    offenders = []
    for path in sorted((BACKEND_DIR / "app").rglob("*.py")):
        for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            for match in USER_FACING_LITERAL.finditer(line):
                if re.search(r"\b(buyer|merchant)s?\b", match.group("text"), re.IGNORECASE):
                    offenders.append(f"{path.name}:{lineno}: {match.group('text')}")
    assert offenders == []


# Every string here is raised by the backend AND mirrored verbatim by Demo Mode.
SHARED_ERROR_COPY = [
    "Unlock a Tenant booth first.",
    "Tenant booth could not be provisioned for this ticket.",
    'Visitor QR "${normalizedQr}" is not registered in this event.',
    "Checkout items must come from this booth's own menu.",
    "Checkout total must be greater than zero.",
    "INVALID_VOID_PIN: Invalid Organizer Admin PIN.",
    "VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in ",
    "Invalid ledger cursor. Reload the ledger from the first page.",
]


@pytest.mark.skipif(
    not FRONTEND_SRC.is_dir(), reason="frontend checkout not present"
)
def test_demo_mode_mirrors_backend_error_copy() -> None:
    source = "\n".join(p.read_text(encoding="utf-8") for p in FRONTEND_DEMO_SOURCES)
    missing = [text for text in SHARED_ERROR_COPY if text not in source]
    assert missing == []
    for stale in ("Buyer QR", "Unlock a merchant booth", "Merchant booth could not", "Line items total"):
        assert stale not in source
