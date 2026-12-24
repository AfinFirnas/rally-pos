"""Public fanmeet page of one booth (Phase 19).

Anyone, signed in or not, no ticket needed:
    GET /api/events/{event_id}/booths/{booth_id}/fanmeet?scope=event|all_time
        ETag / If-None-Match: 304 while nothing on the page changed
Signed-in visitor:
    GET /api/events/{event_id}/booths/{booth_id}/fanmeet/me?scope=event|all_time
"""

from __future__ import annotations

from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Request, Response, status
from psycopg import Connection

from ... import limits, rate_limit
from ...database import get_db
from ...identity.dependencies import get_current_user
from ...schemas import FanmeetBoardOut, MyFanmeetStandingOut, SupporterScope
from ...services import fanmeet_service

router = APIRouter(prefix="/api/events/{event_id}/booths/{booth_id}/fanmeet", tags=["fanmeet"])


@router.get("", response_model=FanmeetBoardOut, responses={status.HTTP_304_NOT_MODIFIED: {"model": None}})
def get_fanmeet_board(
    event_id: UUID,
    booth_id: UUID,
    request: Request,
    response: Response,
    scope: SupporterScope = "event",
    if_none_match: Annotated[str | None, Header(max_length=1_000)] = None,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> Any:
    rate_limit.take(conn, limits.FANMEET_ADDRESS.key(rate_limit.client_ip(request)))
    with conn.cursor() as cur:
        board, etag = fanmeet_service.public_board(cur, event_id=str(event_id), booth_id=str(booth_id), scope=scope)
    # The same page for everybody: caches may keep it, but must ask first.
    headers = {"ETag": etag, "Cache-Control": "public, no-cache"}
    if fanmeet_service.etag_matches(if_none_match, etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    response.headers.update(headers)
    return board


@router.get("/me", response_model=MyFanmeetStandingOut)
def get_my_fanmeet_standing(
    event_id: UUID,
    booth_id: UUID,
    scope: SupporterScope = "event",
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> MyFanmeetStandingOut:
    user_id = str(current_user["id"])
    rate_limit.take(conn, limits.FANMEET_STANDING.key(user_id))
    with conn.cursor() as cur:
        return fanmeet_service.my_standing(
            cur, event_id=str(event_id), booth_id=str(booth_id), scope=scope, user_id=user_id
        )
