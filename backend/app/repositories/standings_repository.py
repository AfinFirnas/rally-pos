"""Leaderboard rollups (migration 017): booth_supporter_standings, event_user_standings.

Reads walk idx_booth_standings_rank / idx_event_standings_rank in board order
and never add up sales. Writes rewrite one visitor's rows from that visitor's
completed sales. Scoring stays in sales/scoring.py: this file only stores the
points it is given.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from psycopg import Cursor

Row = dict[str, Any]

ALL_TIME_EVENT_KEY = "00000000-0000-0000-0000-000000000000"

# Positive-only cache: once migration 017 is applied it does not go away.
_standings_seen = False


def standings_present(cur: Cursor[Row]) -> bool:
    """True once migration 017 is applied (checked without aborting the transaction)."""
    global _standings_seen
    if not _standings_seen:
        cur.execute("SELECT to_regclass('public.event_user_standings') IS NOT NULL AS present")
        _standings_seen = bool(cur.fetchone()["present"])
    return _standings_seen


@dataclass(frozen=True)
class Board:
    """One supporter board: a brand's booth at one event, or all its booths."""

    brand_id: str
    event_id: str | None = None

    @property
    def key(self) -> Row:
        return {
            "scope_type": "all_time" if self.event_id is None else "event",
            "brand_id": self.brand_id,
            "event_id_key": self.event_id or ALL_TIME_EVENT_KEY,
        }


_ON_BOARD = "s.scope_type = %(scope_type)s AND s.brand_id = %(brand_id)s AND s.event_id_key = %(event_id_key)s"
# Repeating the index predicate lets PostgreSQL use the partial index.
_RANKED = f"{_ON_BOARD} AND s.total_spend_idr > 0"
_BOARD_ORDER = "s.total_spend_idr DESC, s.first_tx_at ASC, s.user_id ASC"
_REVERSE_BOARD_ORDER = "s.total_spend_idr ASC, s.first_tx_at DESC, s.user_id DESC"
# The two index ranges in front of a supporter: a higher total, or the same
# total and an earlier first purchase.
_HIGHER_TOTAL = f"{_RANKED} AND s.total_spend_idr > %(total)s"
_TIED_BUT_EARLIER = f"{_RANKED} AND s.total_spend_idr = %(total)s AND (s.first_tx_at, s.user_id) < (%(first)s, %(user_id)s)"

# The inner query needs nothing but the index; photos are read for its rows only.
TOP_SUPPORTERS_SQL = f"""
    SELECT s.user_id, s.total_spend_idr, s.transaction_count, s.items_count, s.first_tx_at, s.last_tx_at,
           u.username, u.anonymous_leaderboard, u.avatar_url
    FROM (
        SELECT s.user_id, s.total_spend_idr, s.transaction_count, s.items_count, s.first_tx_at, s.last_tx_at
        FROM public.booth_supporter_standings s
        WHERE {_RANKED}
        ORDER BY {_BOARD_ORDER}
        LIMIT %(limit)s
    ) s
    JOIN public.users u ON u.id = s.user_id
    ORDER BY {_BOARD_ORDER}
"""


# ----------------------------------------------------------------------------
# Booth boards: reads
# ----------------------------------------------------------------------------
def top_supporters(cur: Cursor[Row], board: Board, *, limit: int | None = None) -> list[Row]:
    """The first `limit` supporters (all of them for None) in board order, with `rank`."""
    cur.execute(TOP_SUPPORTERS_SQL, {**board.key, "limit": limit})
    return [{**row, "rank": rank} for rank, row in enumerate(cur.fetchall(), start=1)]


def board_summary(cur: Cursor[Row], board: Board) -> Row:
    """supporter_count, total_spend_idr and the time of the last change."""
    cur.execute(
        f"""
        SELECT COUNT(*)::INT AS supporter_count,
               COALESCE(SUM(s.total_spend_idr), 0)::BIGINT AS total_spend_idr,
               MAX(s.updated_at) AS updated_at
        FROM public.booth_supporter_standings s
        WHERE {_RANKED}
        """,
        board.key,
    )
    return cur.fetchone()


def find_supporter(cur: Cursor[Row], board: Board, user_id: Any) -> Row | None:
    cur.execute(
        f"SELECT * FROM public.booth_supporter_standings s WHERE {_RANKED} AND s.user_id = %(user_id)s",
        {**board.key, "user_id": user_id},
    )
    return cur.fetchone()


def _place(board: Board, standing: Row) -> Row:
    return {
        **board.key,
        "total": standing["total_spend_idr"],
        "first": standing["first_tx_at"],
        "user_id": standing["user_id"],
    }


def rank_of(cur: Cursor[Row], board: Board, standing: Row) -> int:
    """1 + the supporters strictly ahead, counted inside the index."""
    cur.execute(
        f"""
        SELECT (
            (SELECT COUNT(*) FROM public.booth_supporter_standings s WHERE {_HIGHER_TOTAL})
            + (SELECT COUNT(*) FROM public.booth_supporter_standings s WHERE {_TIED_BUT_EARLIER})
            + 1
        )::INT AS rank
        """,
        _place(board, standing),
    )
    return int(cur.fetchone()["rank"])


def supporter_ahead_of(cur: Cursor[Row], board: Board, standing: Row) -> Row | None:
    """The supporter one rank up, or None for #1. Reads at most one row per range."""
    for ahead in (_TIED_BUT_EARLIER, _HIGHER_TOTAL):
        cur.execute(
            f"""
            SELECT s.user_id, s.total_spend_idr, s.first_tx_at
            FROM public.booth_supporter_standings s
            WHERE {ahead}
            ORDER BY {_REVERSE_BOARD_ORDER}
            LIMIT 1
            """,
            _place(board, standing),
        )
        row = cur.fetchone()
        if row:
            return row
    return None


def supporter_at_rank(cur: Cursor[Row], board: Board, rank: int) -> Row | None:
    """The supporter at `rank`, or None when the board is shorter."""
    cur.execute(
        f"""
        SELECT s.user_id, s.total_spend_idr, s.first_tx_at
        FROM public.booth_supporter_standings s
        WHERE {_RANKED}
        ORDER BY {_BOARD_ORDER}
        LIMIT 1 OFFSET %(offset)s
        """,
        {**board.key, "offset": rank - 1},
    )
    return cur.fetchone()


def anonymous_supporter_ids(cur: Cursor[Row], board: Board) -> list[str]:
    cur.execute(
        f"""
        SELECT s.user_id
        FROM public.booth_supporter_standings s
        JOIN public.users u ON u.id = s.user_id
        WHERE {_RANKED} AND u.anonymous_leaderboard
        """,
        board.key,
    )
    return [str(row["user_id"]) for row in cur.fetchall()]


# ----------------------------------------------------------------------------
# Booth boards: write
# ----------------------------------------------------------------------------
def recompute_supporter(cur: Cursor[Row], board: Board, user_id: Any) -> None:
    """Rewrite one supporter's row from their completed sales; remove it when none are left."""
    params = {**board.key, "event_id": board.event_id, "user_id": user_id}
    cur.execute(
        """
        INSERT INTO public.booth_supporter_standings AS s (
            scope_type, brand_id, event_id_key, user_id,
            total_spend_idr, transaction_count, items_count, first_tx_at, last_tx_at, updated_at
        )
        SELECT
            %(scope_type)s::TEXT, %(brand_id)s::UUID, %(event_id_key)s::UUID, %(user_id)s::UUID,
            SUM(tx.actual_amount_idr)::BIGINT,
            COUNT(*)::INT,
            COALESCE(SUM((
                SELECT SUM(ti.quantity) FROM public.transaction_items ti WHERE ti.transaction_id = tx.id
            )), 0)::INT,
            MIN(tx.created_at),
            MAX(tx.created_at),
            clock_timestamp()
        FROM public.tenant_events te
        JOIN public.event_participants ep ON ep.event_id = te.event_id AND ep.user_id = %(user_id)s::UUID
        JOIN public.transactions tx
          ON tx.event_id = te.event_id AND tx.participant_id = ep.id
         AND tx.tenant_event_id = te.id AND tx.status = 'completed'
        WHERE te.tenant_id = %(brand_id)s::UUID
          AND (%(event_id)s::UUID IS NULL OR te.event_id = %(event_id)s::UUID)
        HAVING COUNT(*) > 0
        ON CONFLICT (scope_type, brand_id, event_id_key, user_id) DO UPDATE SET
            total_spend_idr = EXCLUDED.total_spend_idr,
            transaction_count = EXCLUDED.transaction_count,
            items_count = EXCLUDED.items_count,
            first_tx_at = EXCLUDED.first_tx_at,
            last_tx_at = EXCLUDED.last_tx_at,
            updated_at = EXCLUDED.updated_at
        """,
        params,
    )
    if cur.rowcount == 0:
        cur.execute(
            f"DELETE FROM public.booth_supporter_standings s WHERE {_ON_BOARD} AND s.user_id = %(user_id)s", params
        )


# ----------------------------------------------------------------------------
# Event leaderboard
# ----------------------------------------------------------------------------
_EVENT_ENTRY_COLUMNS = """
    ep.id AS participant_id, ep.event_id, ep.user_id, ep.leaderboard_idr, ep.streak_expires_at,
    u.username, u.anonymous_leaderboard, u.avatar_url
"""

EVENT_RANKED_SQL = f"""
    SELECT {_EVENT_ENTRY_COLUMNS},
           s.total_points AS points, s.unique_stamps AS stamps_count, s.first_tx_at
    FROM public.event_user_standings s
    JOIN public.event_participants ep ON ep.event_id = s.event_id AND ep.user_id = s.user_id
    JOIN public.users u ON u.id = s.user_id
    WHERE s.event_id = %(event_id)s AND s.total_points > 0
    ORDER BY s.total_points DESC, s.unique_stamps DESC, s.first_tx_at ASC, s.user_id ASC
"""

# Checked in, but nothing scored yet: listed below everybody with points.
_EVENT_UNRANKED_SQL = f"""
    SELECT {_EVENT_ENTRY_COLUMNS},
           0 AS points, s.first_tx_at,
           (SELECT COUNT(*) FROM public.stamps st WHERE st.participant_id = ep.id)::INT AS stamps_count
    FROM public.event_participants ep
    JOIN public.users u ON u.id = ep.user_id
    LEFT JOIN public.event_user_standings s ON s.event_id = ep.event_id AND s.user_id = ep.user_id
    WHERE ep.event_id = %(event_id)s AND COALESCE(s.total_points, 0) = 0
"""


def event_leaderboard(cur: Cursor[Row], event_id: Any) -> list[Row]:
    """Everybody at the event: the ranked visitors in board order, then those without points."""
    rows: list[Row] = []
    for sql in (EVENT_RANKED_SQL, _EVENT_UNRANKED_SQL):
        cur.execute(sql, {"event_id": event_id})
        rows.extend(cur.fetchall())
    return rows


def event_points(cur: Cursor[Row], event_ids: Iterable[Any]) -> dict[tuple[str, str], int]:
    """Points by (event id, user id); visitors without a sale are absent."""
    cur.execute(
        """
        SELECT event_id, user_id, total_points FROM public.event_user_standings
        WHERE event_id = ANY(%s::UUID[])
        """,
        ([str(event_id) for event_id in event_ids],),
    )
    return {(str(row["event_id"]), str(row["user_id"])): int(row["total_points"]) for row in cur.fetchall()}


def write_event_standings(cur: Cursor[Row], event_id: Any, points_by_participant: Mapping[str, int]) -> None:
    """Rewrite the event rows of these visitors: the given points, the rest from
    their completed sales and stamps. Visitors without a sale left lose their row."""
    params = {
        "event_id": event_id,
        "participant_ids": list(points_by_participant),
        "points": list(points_by_participant.values()),
    }
    cur.execute(
        """
        INSERT INTO public.event_user_standings (
            event_id, user_id, total_points, unique_stamps, total_spend_idr, first_tx_at, last_tx_at, updated_at
        )
        SELECT
            ep.event_id,
            ep.user_id,
            given.points,
            (SELECT COUNT(*) FROM public.stamps st WHERE st.participant_id = ep.id)::INT,
            sales.total_spend_idr,
            sales.first_tx_at,
            sales.last_tx_at,
            clock_timestamp()
        FROM unnest(%(participant_ids)s::UUID[], %(points)s::BIGINT[]) AS given (participant_id, points)
        JOIN public.event_participants ep ON ep.id = given.participant_id AND ep.event_id = %(event_id)s
        CROSS JOIN LATERAL (
            SELECT SUM(tx.actual_amount_idr)::BIGINT AS total_spend_idr,
                   MIN(tx.created_at) AS first_tx_at,
                   MAX(tx.created_at) AS last_tx_at
            FROM public.transactions tx
            WHERE tx.event_id = ep.event_id AND tx.participant_id = ep.id AND tx.status = 'completed'
        ) sales
        WHERE sales.total_spend_idr IS NOT NULL
        ON CONFLICT (event_id, user_id) DO UPDATE SET
            total_points = EXCLUDED.total_points,
            unique_stamps = EXCLUDED.unique_stamps,
            total_spend_idr = EXCLUDED.total_spend_idr,
            first_tx_at = EXCLUDED.first_tx_at,
            last_tx_at = EXCLUDED.last_tx_at,
            updated_at = EXCLUDED.updated_at
        """,
        params,
    )
    cur.execute(
        """
        DELETE FROM public.event_user_standings s
        USING public.event_participants ep
        WHERE s.event_id = %(event_id)s
          AND ep.id = ANY(%(participant_ids)s::UUID[])
          AND ep.event_id = s.event_id AND ep.user_id = s.user_id
          AND NOT EXISTS (
              SELECT 1 FROM public.transactions tx
              WHERE tx.event_id = ep.event_id AND tx.participant_id = ep.id AND tx.status = 'completed'
          )
        """,
        params,
    )


# ----------------------------------------------------------------------------
# What the write path reads and locks
# ----------------------------------------------------------------------------
def lock_visitor(cur: Cursor[Row], user_id: Any) -> None:
    """One standings update per visitor at a time: their all-time row also
    counts sales at other booths and events that may be committing right now."""
    cur.execute("SELECT 1 FROM public.users WHERE id = %s FOR NO KEY UPDATE", (user_id,))


def lock_scoring_rules(cur: Cursor[Row], event_id: Any) -> Row:
    """The event with its current rules, kept from changing until this commits.
    (An organizer's edit locks the event FOR UPDATE and then rescores it.)"""
    cur.execute("SELECT * FROM public.events WHERE id = %s FOR KEY SHARE", (event_id,))
    return cur.fetchone()


def completed_event_sales(cur: Cursor[Row], event_id: Any) -> list[Row]:
    """What scoring needs of every credited sale at the event."""
    cur.execute(
        """
        SELECT id, participant_id, tenant_event_id, actual_amount_idr, multiplier_applied,
               hidden_bounty_bonus_idr, status, created_at
        FROM public.transactions
        WHERE event_id = %s AND status = 'completed' AND participant_id IS NOT NULL
        """,
        (event_id,),
    )
    return cur.fetchall()
