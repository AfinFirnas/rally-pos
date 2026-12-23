"""GET /api/events/{event_id}/stream: Server-Sent Events for one Event Hub.

Auth uses the standard `Authorization: Bearer <token>` header via fetch()
instead of EventSource query params, keeping tokens out of URLs and logs.
The pooled DB connection is released immediately after auth so open streams
never pin pool capacity.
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
from ..identity.dependencies import bearer_scheme
from ..identity.tokens import authenticate_token
from ..live_events import SSE_HEADERS, sse_stream

router = APIRouter(tags=["live"])

_DB_ACQUIRE_TIMEOUT_SECONDS = 10.0


def canonical_event_id(raw: str) -> str:
    """Normalize event UUID spelling so subscribers and publishers match."""
    try:
        return str(uuid.UUID(raw))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc


def _authorize_stream(token: str, event_id: str) -> dict[str, Any]:
    with ExitStack() as stack:
        try:
            conn = stack.enter_context(pool.connection(timeout=_DB_ACQUIRE_TIMEOUT_SECONDS))
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Database connection unavailable.",
            ) from exc

        user = authenticate_token(conn, token)
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
            if not cur.fetchone():
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")
        return user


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
    await run_in_threadpool(_authorize_stream, credentials.credentials, canonical_id)
    return StreamingResponse(
        sse_stream(canonical_id, is_disconnected=request.is_disconnected),
        media_type="text/event-stream",
        headers=SSE_HEADERS,
    )