"""Top Supporters of one booth (Phase 17a).

Seller (booth owner) or organizer:
    GET   /api/booths/{booth_id}/supporters?scope=event|all_time
    PATCH /api/booths/{booth_id}/supporters/settings
    PATCH /api/booths/{booth_id}/supporters/{buyer_user_id}/perk?scope=event|all_time
Signed-in visitor (the board is public as soon as the seller shows it):
    GET   /api/booths/{booth_id}/supporters/public
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection

from ...database import get_db
from ...events.repo import require_event
from ...identity.dependencies import get_current_user, require_booth
from ...domain.fanmeet_rules import PRIVATE_BOARD
from ...schemas import (
    FanmeetSettingsOut,
    PublicSupportersResponse,
    SupporterPerkOut,
    SupporterScope,
    SupportersResponse,
    UpdateSupporterPerkRequest,
    UpdateSupporterSettingsRequest,
)
from ...services import fanmeet_service
from ...services.standings_service import require_standings
from .. import supporters
from ..access import require_booth_access
from ..booths_repo import fetch_booth_with_owner, fetch_brand

router = APIRouter(prefix="/api/booths", tags=["supporters"])

BOOTH_NOT_FOUND_MESSAGE = "Booth not found."
SUPPORTER_NOT_FOUND_MESSAGE = "This visitor is not on this supporter board."


def _uuid_or_404(value: str, detail: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail) from exc


@router.get("/{booth_id}/supporters", response_model=SupportersResponse)
def get_booth_supporters(
    booth_id: str,
    scope: SupporterScope = "event",
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> SupportersResponse:
    booth = require_booth_access(conn, _uuid_or_404(booth_id, BOOTH_NOT_FOUND_MESSAGE), current_user)
    with conn.cursor() as cur:
        require_standings(cur)
        brand = fetch_brand(cur, booth["tenant_id"])
        settings = fanmeet_service.settings_out(brand)
        return SupportersResponse(
            booth_id=str(booth["id"]),
            event_id=str(booth["event_id"]),
            scope=scope,
            visibility=settings.supporter_board_visibility,
            settings=settings,
            supporters=supporters.list_supporters(cur, booth, brand, scope),
        )


@router.get("/{booth_id}/supporters/public", response_model=PublicSupportersResponse)
def get_public_supporters(
    booth_id: str,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> PublicSupportersResponse:
    """The top 3 / 10 / 20 the seller chose to show, this event only. Never
    returns user ids, purchases or anything from the booth's menu."""
    viewer_id = str(current_user["id"])
    with conn.cursor() as cur:
        booth = fetch_booth_with_owner(cur, _uuid_or_404(booth_id, BOOTH_NOT_FOUND_MESSAGE))
        if not booth or require_event(cur, booth["event_id"])["status"] == "draft":
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BOOTH_NOT_FOUND_MESSAGE)
        require_standings(cur)
        visibility = fetch_brand(cur, booth["tenant_id"]).get("supporter_board_visibility") or PRIVATE_BOARD
        return supporters.public_board(cur, booth, visibility, viewer_id)


@router.patch("/{booth_id}/supporters/settings", response_model=FanmeetSettingsOut)
def update_supporter_settings(
    booth_id: str,
    payload: UpdateSupporterSettingsRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> FanmeetSettingsOut:
    """Who sees the board, the milestone goal and the supporter tiers.
    Brand-level: applies to this seller's booth at every event."""
    booth = require_booth_access(conn, _uuid_or_404(booth_id, BOOTH_NOT_FOUND_MESSAGE), current_user)
    with conn.transaction():
        with conn.cursor() as cur:
            return fanmeet_service.save_settings(
                cur,
                booth["tenant_id"],
                visibility=payload.supporter_board_visibility,
                goal=payload.fanmeet_goal,
                goal_sent=payload.goal_sent,
                tiers=payload.supporter_tiers,
                tiers_sent=payload.tiers_sent,
            )


@router.patch("/{booth_id}/supporters/{buyer_user_id}/perk", response_model=SupporterPerkOut)
def update_supporter_perk(
    booth_id: str,
    buyer_user_id: str,
    payload: UpdateSupporterPerkRequest,
    scope: SupporterScope = "event",
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> SupporterPerkOut:
    booth = require_booth_access(conn, _uuid_or_404(booth_id, BOOTH_NOT_FOUND_MESSAGE), current_user)
    supporter_id = _uuid_or_404(buyer_user_id, SUPPORTER_NOT_FOUND_MESSAGE)
    with conn.transaction():
        with conn.cursor() as cur:
            require_standings(cur)
            user_id = supporters.find_supporter(cur, booth, scope, supporter_id)
            if user_id is None:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SUPPORTER_NOT_FOUND_MESSAGE)
            return supporters.save_perk(
                cur, booth, scope, user_id, supporter_id, payload, datetime.now(timezone.utc)
            )
