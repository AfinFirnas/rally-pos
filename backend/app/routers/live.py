"""GET /api/events/{event_id}/stream: Server-Sent Events for one Event Hub.

Auth is the normal `Authorization: Bearer <token>` header. The frontend reads
the stream with fetch() (not EventSource), so the token never goes into the
URL, browser history or access logs.

The handler only borrows a pooled DB connection to authenticate, then gives it
back: an open stream must not pin one of the pool's few connections.
"""

from __future__ import annotations

import uuid
from contextlib import ExitStack
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials

from ..database import pool
from ..live_events import SSE_HEADERS, sse_stream
from ..security import _bearer_scheme, _fetch_user_by_id, decode_access_token

router = APIRouter(tags=["live"])


def canonical_event_id(raw: str) -> str:
    """Subscribers and publishers must agree on one spelling of the event UUID."""
    try:
        return str(uuid.UUID(raw))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc


def _authorize_stream(token: str, event_id: str) -> dict[str, Any]:
    payload = decode_access_token(token)
    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token subject.")
    with ExitStack() as stack:
        try:
            conn = stack.enter_context(pool.connection(timeout=10.0))
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Database connection unavailable.",
            ) from exc
        user = _fetch_user_by_id(conn, str(user_id))
        if not user:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authenticated user no longer exists.",
            )
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")
        return user


@router.get("/api/events/{event_id}/stream")
async def stream_event_updates(
    event_id: str,
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
) -> StreamingResponse:
    """Live notices for one event (order.*, meetup.*, bounty.*), plus a
    `: keep-alive` comment every 15 seconds."""
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please provide a Bearer token.",
        )
    event_id = canonical_event_id(event_id)
    await run_in_threadpool(_authorize_stream, credentials.credentials, event_id)
    return StreamingResponse(
        sse_stream(event_id, is_disconnected=request.is_disconnected),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )
