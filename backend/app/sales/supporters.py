"""Top Supporters: who spent the most Rupiah at a booth, and their perks.

Ranks by plain, non-voided spend (no multipliers, no points): highest total
first, ties to whoever bought first. Unclaimed walk-up sales have no visitor
and are left out until they are claimed.

    event      this booth's sales at its event
    all_time   the sales of every booth of the same brand, at any event. A
               booth always has a brand; one that ran a single event simply
               shows that event.

Visitors who chose to be anonymous are masked for everyone, the seller too.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from psycopg import Cursor, errors as pg_errors

from ..identity.privacy import is_anonymous_on_leaderboard, opaque_id
from ..schemas import (
    PublicSupporterOut,
    PublicSupportersResponse,
    SupporterOut,
    SupporterPerkOut,
    SupporterScope,
    UpdateSupporterPerkRequest,
)
from .access import migration_014_missing

Row = dict[str, Any]

PRIVATE_BOARD = "private"
PUBLIC_BOARD_SIZE = {"top3": 3, "top10": 10}

# anonymous_leaderboard and avatar_url are read via to_jsonb(u): databases
# without migrations 003/004 have no such columns.
_RANKED_SQL = """
    WITH spend AS (
        SELECT
            ep.user_id,
            SUM(tx.actual_amount_idr)::BIGINT AS total_spend_idr,
            COUNT(*)::INT AS transaction_count,
            COALESCE(SUM(lines.quantity), 0)::INT AS items_count,
            MIN(tx.created_at) AS first_visit_at,
            MAX(tx.created_at) AS last_visit_at
        FROM public.transactions tx
        JOIN public.event_participants ep ON ep.id = tx.participant_id
        JOIN public.tenant_events te ON te.id = tx.tenant_event_id
        LEFT JOIN LATERAL (
            SELECT SUM(ti.quantity) AS quantity
            FROM public.transaction_items ti
            WHERE ti.transaction_id = tx.id
        ) lines ON TRUE
        WHERE tx.status = 'completed'
          AND te.tenant_id = %(tenant_id)s
          AND (%(event_id)s::UUID IS NULL OR te.event_id = %(event_id)s::UUID)
        GROUP BY ep.user_id
    )
    SELECT
        spend.*,
        ROW_NUMBER() OVER (
            ORDER BY spend.total_spend_idr DESC, spend.first_visit_at ASC, spend.user_id ASC
        )::INT AS rank,
        u.username,
        COALESCE((to_jsonb(u) ->> 'anonymous_leaderboard')::BOOLEAN, FALSE) AS anonymous_leaderboard,
        to_jsonb(u) ->> 'avatar_url' AS avatar_url
    FROM spend
    JOIN public.users u ON u.id = spend.user_id
    ORDER BY rank
"""


def _scope_event_id(booth: Row, scope: SupporterScope) -> str | None:
    """The perk / sales scope: this booth's event, or None for All-Time."""
    return str(booth["event_id"]) if scope == "event" else None


def _ranked_rows(cur: Cursor[Row], booth: Row, scope: SupporterScope) -> list[Row]:
    cur.execute(
        _RANKED_SQL,
        {"tenant_id": str(booth["tenant_id"]), "event_id": _scope_event_id(booth, scope)},
    )
    return cur.fetchall()


def _safe_identity(row: Row) -> Row:
    """Display name and photo, masked for visitors who opted out."""
    if is_anonymous_on_leaderboard(row):
        return {
            "display_name": f"Anonymous Supporter #{row['rank']}",
            "avatar_url": None,
            "is_anonymous": True,
        }
    return {
        "display_name": str(row["username"]),
        "avatar_url": row["avatar_url"] or None,
        "is_anonymous": False,
    }


def _supporter_id(row: Row, booth: Row) -> str:
    """The id that addresses a supporter on this brand's boards. An anonymous
    visitor gets a stand-in: their account id also appears elsewhere."""
    if is_anonymous_on_leaderboard(row):
        return opaque_id(f"supporter:{booth['tenant_id']}", row["user_id"])
    return str(row["user_id"])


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


def list_supporters(cur: Cursor[Row], booth: Row, scope: SupporterScope) -> list[SupporterOut]:
    """The whole board for the seller, with perk status."""
    perks = _perks_by_user(cur, booth, scope)
    supporters: list[SupporterOut] = []
    for row in _ranked_rows(cur, booth, scope):
        perk = perks.get(str(row["user_id"]), {})
        supporters.append(
            SupporterOut(
                rank=row["rank"],
                user_id=_supporter_id(row, booth),
                total_spend_idr=row["total_spend_idr"],
                transaction_count=row["transaction_count"],
                items_count=row["items_count"],
                last_visit_at=row["last_visit_at"],
                perk_claimed=bool(perk.get("perk_claimed", False)),
                perk_note=perk.get("perk_note"),
                **_safe_identity(row),
            )
        )
    return supporters


def board_visibility(brand: Row | None) -> str:
    """Private until the seller opts in (and before migration 014)."""
    return str((brand or {}).get("supporter_board_visibility") or PRIVATE_BOARD)


def public_board(cur: Cursor[Row], booth: Row, visibility: str, viewer_id: str) -> PublicSupportersResponse:
    """This event's top N for checked-in visitors: nothing at all when private."""
    size = PUBLIC_BOARD_SIZE.get(visibility)
    if size is None:
        return PublicSupportersResponse(visibility=PRIVATE_BOARD, supporters=[])
    supporters = []
    for row in _ranked_rows(cur, booth, "event")[:size]:
        identity = _safe_identity(row)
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


def save_visibility(cur: Cursor[Row], tenant_id: Any, visibility: str, now: datetime) -> None:
    try:
        cur.execute(
            """
            UPDATE public.tenants
            SET supporter_board_visibility = %s, updated_at = %s
            WHERE id = %s
            """,
            (visibility, now, tenant_id),
        )
    except pg_errors.UndefinedColumn as exc:
        raise migration_014_missing() from exc


def find_supporter(cur: Cursor[Row], booth: Row, scope: SupporterScope, supporter_id: str) -> str | None:
    """The account behind a supporter id of this board, if there is one."""
    for row in _ranked_rows(cur, booth, scope):
        if _supporter_id(row, booth) == supporter_id:
            return str(row["user_id"])
    return None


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
