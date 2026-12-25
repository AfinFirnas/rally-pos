from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection

from ..database import get_db
from ..events.repo import event_not_found, require_event
from ..identity.dependencies import get_optional_current_user
from ..identity.privacy import anonymize_leaderboard_entries, is_anonymous_on_leaderboard
from ..identity.roles import is_organizer
from ..repositories.standings_repository import event_leaderboard
from ..sales.rules import compute_leaderboard_standing
from ..schemas import LeaderboardEntryOut, LeaderboardResponse
from ..services.standings_service import require_event_standings

router = APIRouter(prefix="/api/events", tags=["leaderboard"])


@router.get("/{event_id}/leaderboard", response_model=LeaderboardResponse)
def get_event_leaderboard(
    event_id: str,
    viewer: dict[str, Any] | None = Depends(get_optional_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LeaderboardResponse:
    """Everybody at the event by confirmed Rupiah spend, from the
    event_user_standings rollup. The board is public: totals and handles are on
    it, account ids are not, and anonymous visitors have no handle or photo."""
    with conn.cursor() as cur:
        event = require_event(cur, event_id)
        if event["status"] == "draft" and not is_organizer(viewer):
            raise event_not_found()
        require_event_standings(cur)
        rows = event_leaderboard(cur, event_id)

    ranked = anonymize_leaderboard_entries(
        compute_leaderboard_standing(rows),
        {str(row["user_id"]) for row in rows if is_anonymous_on_leaderboard(row)},
        viewer_id=str(viewer["id"]) if viewer else None,
    )
    return LeaderboardResponse(
        event_id=event_id,
        entries=[LeaderboardEntryOut.model_validate(entry) for entry in ranked],
    )
