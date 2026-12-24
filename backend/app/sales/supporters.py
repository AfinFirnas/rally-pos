"""Top Supporters as the seller sees them: the whole board and its perks.

Ranks by plain, non-voided spend (no multipliers, no points), from the rollup
in repositories/standings_repository.py. Unclaimed walk-up sales have no
visitor and are left out until they are claimed.

    event      this booth's sales at its event
    all_time   the sales of every booth of the same brand, at any event. A
               booth always has a brand; one that ran a single event simply
               shows that event.

Visitors who chose to be anonymous are masked for everyone, the seller too.
What the public sees of the board is in services/fanmeet_service.py.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from psycopg import Cursor, errors as pg_errors

from ..domain.fanmeet_rules import PUBLIC_BOARD_SIZE, public_identity, resolve_tier, supporter_tiers
from ..identity.privacy import opaque_id
from ..repositories import standings_repository as standings
from ..schemas import (
    PublicSupporterOut,
    PublicSupportersResponse,
    SupporterOut,
    SupporterPerkOut,
    SupporterScope,
    UpdateSupporterPerkRequest,
)
from ..services.fanmeet_service import board_for
from .access import migration_014_missing

Row = dict[str, Any]


def _scope_event_id(booth: Row, scope: SupporterScope) -> str | None:
    """The perk scope: this booth's event, or None for All-Time."""
    return str(booth["event_id"]) if scope == "event" else None


def _identity(row: Row) -> Row:
    """Display name and photo, masked for visitors who opted out."""
    return vars(
        public_identity(
            rank=row["rank"],
            username=row["username"],
            avatar_url=row["avatar_url"],
            is_anonymous=row["anonymous_leaderboard"],
        )
    )


def _anonymous_supporter_id(booth: Row, user_id: Any) -> str:
    """Stands in for an anonymous visitor's account id, which also appears elsewhere."""
    return opaque_id(f"supporter:{booth['tenant_id']}", user_id)


def _perks_by_user(cur: Cursor[Row], booth: Row, scope: SupporterScope) -> dict[str, Row]:
    try:
        cur.execute(
            """
            SELECT * FROM public.booth_supporter_perks
            WHERE tenant_id = %s AND event_id IS NOT DISTINCT FROM %s::UUID
            """,
            (booth["tenant_id"], _scope_event_id(booth, scope)),
        )
    except pg_errors.UndefinedTable as exc:
        raise migration_014_missing() from exc
    return {str(row["buyer_user_id"]): row for row in cur.fetchall()}


def list_supporters(cur: Cursor[Row], booth: Row, brand: Row, scope: SupporterScope) -> list[SupporterOut]:
    """The whole board for the seller, with tiers and perk status."""
    perks = _perks_by_user(cur, booth, scope)
    tiers = supporter_tiers(brand.get("supporter_tiers"))
    supporters: list[SupporterOut] = []
    for row in standings.top_supporters(cur, board_for(booth, scope, brand_id=brand["id"])):
        perk = perks.get(str(row["user_id"]), {})
        tier = resolve_tier(row["total_spend_idr"], tiers)
        supporters.append(
            SupporterOut(
                rank=row["rank"],
                user_id=(
                    _anonymous_supporter_id(booth, row["user_id"])
                    if row["anonymous_leaderboard"]
                    else str(row["user_id"])
                ),
                total_spend_idr=row["total_spend_idr"],
                transaction_count=row["transaction_count"],
                items_count=row["items_count"],
                last_visit_at=row["last_tx_at"],
                tier=tier.name if tier else None,
                perk_claimed=bool(perk.get("perk_claimed", False)),
                perk_note=perk.get("perk_note"),
                **_identity(row),
            )
        )
    return supporters


def public_board(cur: Cursor[Row], booth: Row, visibility: str, viewer_id: str) -> PublicSupportersResponse:
    """This event's top N: nothing at all when private."""
    size = PUBLIC_BOARD_SIZE[visibility]
    if size == 0:
        return PublicSupportersResponse(visibility=visibility, supporters=[])
    supporters = []
    for row in standings.top_supporters(cur, board_for(booth, "event", brand_id=booth["tenant_id"]), limit=size):
        identity = _identity(row)
        supporters.append(
            PublicSupporterOut(
                rank=row["rank"],
                display_name=identity["display_name"],
                avatar_url=identity["avatar_url"],
                total_spend_idr=row["total_spend_idr"],
                is_current_user=str(row["user_id"]) == viewer_id,
            )
        )
    return PublicSupportersResponse(visibility=visibility, supporters=supporters)


def find_supporter(cur: Cursor[Row], booth: Row, scope: SupporterScope, supporter_id: str) -> str | None:
    """The account behind a supporter id of this board, if there is one."""
    board = board_for(booth, scope, brand_id=booth["tenant_id"])
    anonymous = standings.anonymous_supporter_ids(cur, board)
    for user_id in anonymous:
        if _anonymous_supporter_id(booth, user_id) == supporter_id:
            return user_id
    # An anonymous visitor's real id is no supporter id.
    if supporter_id in anonymous or standings.find_supporter(cur, board, supporter_id) is None:
        return None
    return supporter_id


def save_perk(
    cur: Cursor[Row],
    booth: Row,
    scope: SupporterScope,
    user_id: str,
    supporter_id: str,
    payload: UpdateSupporterPerkRequest,
    now: datetime,
) -> SupporterPerkOut:
    """Create or partially update one supporter's perk on this board.

    claimed_at is the time the perk was first ticked; unticking clears it.
    """
    try:
        cur.execute(
            """
            INSERT INTO public.booth_supporter_perks AS perk
                (tenant_id, event_id, buyer_user_id, perk_claimed, perk_note, claimed_at)
            VALUES (
                %(tenant_id)s, %(event_id)s, %(user_id)s,
                COALESCE(%(claimed)s::BOOLEAN, FALSE),
                %(note)s,
                CASE WHEN %(claimed)s::BOOLEAN THEN %(now)s::TIMESTAMPTZ END
            )
            ON CONFLICT (tenant_id, event_id, buyer_user_id) DO UPDATE
            SET perk_claimed = COALESCE(%(claimed)s::BOOLEAN, perk.perk_claimed),
                perk_note = CASE WHEN %(note_sent)s THEN EXCLUDED.perk_note ELSE perk.perk_note END,
                claimed_at = CASE
                    WHEN COALESCE(%(claimed)s::BOOLEAN, perk.perk_claimed)
                        THEN COALESCE(perk.claimed_at, %(now)s::TIMESTAMPTZ)
                END
            RETURNING *
            """,
            {
                "tenant_id": booth["tenant_id"],
                "event_id": _scope_event_id(booth, scope),
                "user_id": user_id,
                "claimed": payload.perk_claimed,
                "note": payload.perk_note,
                "note_sent": payload.note_sent,
                "now": now,
            },
        )
    except pg_errors.UndefinedTable as exc:
        raise migration_014_missing() from exc
    row = cur.fetchone()
    return SupporterPerkOut(
        user_id=supporter_id,
        scope=scope,
        perk_claimed=row["perk_claimed"],
        perk_note=row["perk_note"],
        claimed_at=row["claimed_at"],
    )
