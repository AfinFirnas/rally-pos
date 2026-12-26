"""The fanmeet page of a booth: the public board, a visitor's own standing and
the seller's settings.

The board is the same for everybody, signed in or not, so it can be cached and
carries an ETag. Who the viewer is only matters to my_standing().
"""

from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor, errors as pg_errors
from psycopg.types.json import Jsonb

from ..config import settings
from ..domain.fanmeet_rules import (
    PRIVATE_BOARD,
    PUBLIC_BOARD_SIZE,
    Standing,
    SupporterTier,
    public_identity,
    resolve_tier,
    rupiah_to_enter_board,
    rupiah_to_overtake,
    supporter_tiers,
)
from ..repositories import fanmeet_repository, standings_repository as standings
from ..repositories.standings_repository import Board
from ..sales.access import migration_014_missing
from ..schema_modules.fanmeet import (
    FanmeetBoardOut,
    FanmeetGoalOut,
    FanmeetGoalSetting,
    FanmeetSettingsOut,
    FanmeetSupporterOut,
    MyFanmeetStandingOut,
    SupporterTierSetting,
)
from ..schema_modules.supporters import UpdateSupporterSettingsRequest
from .standings_service import migration_017_missing, require_standings

Row = dict[str, Any]

BOOTH_NOT_FOUND_MESSAGE = "This booth was not found at this event."


def board_for(booth: Row, scope: str, *, brand_id: Any) -> Board:
    """`event`: this booth at its event. `all_time`: every booth of its brand."""
    return Board(str(brand_id), str(booth["event_id"]) if scope == "event" else None)


def _tier_name(total_spend_idr: int, tiers: tuple[SupporterTier, ...]) -> str | None:
    tier = resolve_tier(total_spend_idr, tiers)
    return tier.name if tier else None


def _tiers_out(tiers: tuple[SupporterTier, ...]) -> list[SupporterTierSetting]:
    return [SupporterTierSetting(name=tier.name, min_spend_idr=tier.min_spend_idr) for tier in tiers]


def _require_booth(cur: Cursor[Row], event_id: str, booth_id: str) -> Row:
    require_standings(cur)
    booth = fanmeet_repository.fetch_fanmeet_booth(cur, event_id=event_id, booth_id=booth_id)
    # Drafts are the organizers' business until they go live.
    if not booth or booth["event_status"] == "draft":
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BOOTH_NOT_FOUND_MESSAGE)
    return booth


# ----------------------------------------------------------------------------
# The public board
# ----------------------------------------------------------------------------
def supporters_out(rows: list[Row], tiers: tuple[SupporterTier, ...]) -> list[FanmeetSupporterOut]:
    result = []
    for row in rows:
        who = public_identity(
            rank=row["rank"],
            username=row["username"],
            avatar_url=row["avatar_url"],
            is_anonymous=row["anonymous_leaderboard"],
        )
        result.append(
            FanmeetSupporterOut(
                rank=row["rank"],
                display_name=who.display_name,
                avatar_url=who.avatar_url,
                is_anonymous=who.is_anonymous,
                total_spend_idr=row["total_spend_idr"],
                tier=_tier_name(row["total_spend_idr"], tiers),
            )
        )
    return result


def _etag(board: FanmeetBoardOut, *freshness: Any) -> str:
    """Changes whenever the page would. Keyed, because the booth's total is in
    it and is not public without a goal."""
    content = json.dumps([board.model_dump(mode="json"), *(str(part) for part in freshness)], sort_keys=True)
    digest = hmac.new(settings.jwt_secret.encode(), f"fanmeet-etag:{content}".encode(), hashlib.sha256)
    return f'"{digest.hexdigest()[:32]}"'


def public_board(cur: Cursor[Row], *, event_id: str, booth_id: str, scope: str) -> tuple[FanmeetBoardOut, str]:
    """The page and its ETag. A private board says that it is private, and its
    ETag does not move with sales either."""
    booth = _require_booth(cur, event_id, booth_id)
    visibility = booth["supporter_board_visibility"]
    size = PUBLIC_BOARD_SIZE[visibility]
    page = FanmeetBoardOut(
        event_id=str(booth["event_id"]),
        event_name=booth["event_name"],
        event_status=booth["event_status"],
        booth_id=str(booth["booth_id"]),
        booth_number=booth["booth_number"],
        brand_name=booth["brand_name"],
        image_url=booth["image_url"],
        scope=scope,
        visibility=visibility,
        board_size=size,
    )
    if visibility == PRIVATE_BOARD:
        return page, _etag(page)

    board = board_for(booth, scope, brand_id=booth["brand_id"])
    summary = standings.board_summary(cur, board)
    tiers = supporter_tiers(booth["supporter_tiers"])
    page.supporter_count = summary["supporter_count"]
    page.tiers = _tiers_out(tiers)
    page.supporters = supporters_out(standings.top_supporters(cur, board, limit=size), tiers)
    if booth["fanmeet_goal_target_idr"] is not None:
        page.goal = FanmeetGoalOut(
            label=booth["fanmeet_goal_label"],
            target_idr=booth["fanmeet_goal_target_idr"],
            raised_idr=summary["total_spend_idr"],
        )
    return page, _etag(page, summary["updated_at"], summary["total_spend_idr"])


def etag_matches(if_none_match: str | None, etag: str) -> bool:
    """RFC 9110 weak comparison of an If-None-Match header."""
    if not if_none_match:
        return False
    tags = {tag.strip().removeprefix("W/") for tag in if_none_match.split(",")}
    return "*" in tags or etag in tags


# ----------------------------------------------------------------------------
# "Your standing"
# ----------------------------------------------------------------------------
def _standing(row: Row) -> Standing:
    return Standing(row["total_spend_idr"], row["first_tx_at"], str(row["user_id"]))


def my_standing(
    cur: Cursor[Row], *, event_id: str, booth_id: str, scope: str, user_id: str
) -> MyFanmeetStandingOut:
    """Reads the viewer's row, the one ahead of it and the last one shown."""
    booth = _require_booth(cur, event_id, booth_id)
    visibility = booth["supporter_board_visibility"]
    size = PUBLIC_BOARD_SIZE[visibility]
    result = MyFanmeetStandingOut(scope=scope, visibility=visibility, board_size=size)
    if visibility == PRIVATE_BOARD:
        return result

    board = board_for(booth, scope, brand_id=booth["brand_id"])
    row = standings.find_supporter(cur, board, user_id)
    mine = _standing(row) if row else Standing(0, None, user_id)
    result.total_spend_idr = mine.total_spend_idr
    result.tier = _tier_name(mine.total_spend_idr, supporter_tiers(booth["supporter_tiers"]))
    if row:
        result.rank = standings.rank_of(cur, board, row)
        ahead = standings.supporter_ahead_of(cur, board, row)
        result.gap_to_next_rank_idr = rupiah_to_overtake(mine, _standing(ahead)) if ahead else None
    if result.rank is not None and result.rank <= size:
        result.gap_to_board_idr = 0
    else:
        last_shown = standings.supporter_at_rank(cur, board, size)
        result.gap_to_board_idr = rupiah_to_enter_board(mine, _standing(last_shown) if last_shown else None)
    return result


# ----------------------------------------------------------------------------
# Seller settings
# ----------------------------------------------------------------------------
def settings_out(brand: Row) -> FanmeetSettingsOut:
    """Before migration 017 (or 014) a brand has the defaults."""
    target = brand.get("fanmeet_goal_target_idr")
    return FanmeetSettingsOut(
        supporter_board_visibility=brand.get("supporter_board_visibility") or PRIVATE_BOARD,
        fanmeet_goal=(
            FanmeetGoalSetting(target_idr=target, label=brand["fanmeet_goal_label"]) if target is not None else None
        ),
        supporter_tiers=_tiers_out(supporter_tiers(brand.get("supporter_tiers"))),
        uses_default_tiers=not brand.get("supporter_tiers"),
    )


def save_settings(
    cur: Cursor[Row],
    brand_id: Any,
    *,
    visibility: str | None = None,
    goal: FanmeetGoalSetting | None = None,
    goal_sent: bool = False,
    tiers: list[SupporterTierSetting] | None = None,
    tiers_sent: bool = False,
) -> FanmeetSettingsOut:
    """Save what was sent; no goal / no tiers means "remove" and "use the defaults"."""
    changes: Row = {}
    if visibility is not None:
        changes["supporter_board_visibility"] = visibility
    if goal_sent:
        changes["fanmeet_goal_target_idr"] = goal.target_idr if goal else None
        changes["fanmeet_goal_label"] = goal.label if goal else None
    if tiers_sent:
        changes["supporter_tiers"] = Jsonb([tier.model_dump() for tier in tiers]) if tiers else None
    try:
        return settings_out(fanmeet_repository.save_settings(cur, brand_id, changes))
    except pg_errors.UndefinedColumn as exc:
        if "supporter_board_visibility" in str(exc):
            raise migration_014_missing() from exc
        raise migration_017_missing() from exc
    except pg_errors.CheckViolation as exc:
        # The database only refuses a checked value ('top20') before migration 017.
        raise migration_017_missing() from exc


def save_requested_settings(cur: Cursor[Row], brand_id: Any, payload: UpdateSupporterSettingsRequest) -> FanmeetSettingsOut:
    return save_settings(
        cur,
        brand_id,
        visibility=payload.supporter_board_visibility,
        goal=payload.fanmeet_goal,
        goal_sent=payload.goal_sent,
        tiers=payload.supporter_tiers,
        tiers_sent=payload.tiers_sent,
    )
