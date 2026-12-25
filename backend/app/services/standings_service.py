"""Keeps the leaderboard rollups equal to the sales behind them.

Every sale, claim, revoke and void makes ONE call, sync_transaction_standings,
inside its own transaction. It recomputes from the completed sales instead of
adding or subtracting, so a double void or a missed update cannot leave a
wrong total behind.
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..repositories import standings_repository as standings
from ..repositories.standings_repository import Board

Row = dict[str, Any]

MIGRATION_017_MISSING = (
    "Leaderboards and fanmeet boards are not available yet: "
    "apply sql/migrations/017_phase19_ticketless_and_fanmeet.sql."
)
MIGRATION_018_MISSING = (
    "The event leaderboard is not available yet: "
    "apply sql/migrations/018_phase20_all_rupiah_leaderboards.sql."
)


def migration_017_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_017_MISSING)


def require_standings(cur: Cursor[Row]) -> None:
    if not standings.standings_present(cur):
        raise migration_017_missing()


def require_event_standings(cur: Cursor[Row]) -> None:
    require_standings(cur)
    if not standings.event_standings_present(cur):
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_018_MISSING)


def sync_transaction_standings(cur: Cursor[Row], *, brand_id: Any, participant: Row) -> None:
    """Bring one visitor's standings up to date after their sales changed.

    Call it last, once the sale, its lines and the booth stamp are written.
    A database without migration 017 or 018 keeps selling: the migration fills
    the rollups from the sales when it runs.
    """
    if not standings.standings_present(cur):
        return
    event_id, user_id = str(participant["event_id"]), str(participant["user_id"])
    standings.lock_visitor(cur, user_id)
    for board in (Board(str(brand_id), event_id), Board(str(brand_id))):
        standings.recompute_supporter(cur, board, user_id)
    if standings.event_standings_present(cur):
        standings.recompute_event_visitor(cur, participant["id"])
