"""Keeps the leaderboard rollups equal to the sales behind them.

sync_transaction_standings   the ONE call every sale, claim, revoke and void
                             makes, inside its own transaction
rescore_event                after an organizer edits an event's scoring rules

Both recompute from the completed sales instead of adding or subtracting, so a
double void or a missed update cannot leave a wrong total behind.
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..repositories import standings_repository as standings
from ..repositories.standings_repository import Board
from ..sales.sales_repo import participant_transactions
from ..sales.scoring import score_participants, score_transactions, scoring_rules

Row = dict[str, Any]

MIGRATION_017_MISSING = (
    "Leaderboards and fanmeet boards are not available yet: "
    "apply sql/migrations/017_phase19_ticketless_and_fanmeet.sql."
)


def migration_017_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_017_MISSING)


def require_standings(cur: Cursor[Row]) -> None:
    if not standings.standings_present(cur):
        raise migration_017_missing()


def sync_transaction_standings(cur: Cursor[Row], *, brand_id: Any, participant: Row) -> dict[str, int]:
    """Bring one visitor's standings up to date after their sales changed.

    Call it last, once the sale, its lines and the booth stamp are written.
    Returns the visitor's leaderboard points per transaction id at this event.
    Before migration 017 it only returns the points.
    """
    event_id, user_id = str(participant["event_id"]), str(participant["user_id"])
    standings.lock_visitor(cur, user_id)
    event = standings.lock_scoring_rules(cur, event_id)
    sales = participant_transactions(cur, event_id=event_id, participant_id=participant["id"])
    points = score_transactions(sales, scoring_rules(event))
    if standings.standings_present(cur):
        for board in (Board(str(brand_id), event_id), Board(str(brand_id))):
            standings.recompute_supporter(cur, board, user_id)
        standings.write_event_standings(cur, event_id, {str(participant["id"]): sum(points.values())})
    return points


def rescore_event(cur: Cursor[Row], event: Row) -> None:
    """Every visitor's points again, by the event's new rules. The caller holds
    the event row FOR UPDATE, so no sale can slip in between."""
    if not standings.standings_present(cur):
        return
    sales = standings.completed_event_sales(cur, event["id"])
    scored = score_participants(sales, scoring_rules(event))
    points = {str(sale["participant_id"]): 0 for sale in sales} | scored
    standings.write_event_standings(cur, event["id"], points)
