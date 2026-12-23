from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection

from ..database import get_db
from ..identity.privacy import anonymize_leaderboard_entries, is_anonymous_on_leaderboard
from ..sales.rules import compute_leaderboard_standing
from ..schemas import LeaderboardEntryOut, LeaderboardResponse

router = APIRouter(prefix="/api/events", tags=["leaderboard"])

# Privacy rule: NEVER select or return actual_spent_idr on the public leaderboard.
# anonymous_leaderboard and avatar_url are read via to_jsonb(u) to stay compatible
# with databases where migrations 003/004 have not been applied yet.
_LEADERBOARD_QUERY = """
    SELECT
        ep.id AS participant_id,
        ep.event_id,
        ep.user_id,
        u.username,
        COALESCE((to_jsonb(u) ->> 'anonymous_leaderboard')::BOOLEAN, FALSE)
            AS anonymous_leaderboard,
        to_jsonb(u) ->> 'avatar_url' AS avatar_url,
        ep.leaderboard_idr,
        ep.streak_expires_at,
        COALESCE(sc.stamps_count, 0)::INT AS stamps_count
    FROM public.event_participants ep
    JOIN public.users u ON u.id = ep.user_id
    LEFT JOIN (
        SELECT participant_id, COUNT(*)::INT AS stamps_count
        FROM public.stamps
        WHERE event_id = %s
        GROUP BY participant_id
    ) sc ON sc.participant_id = ep.id
    WHERE ep.event_id = %s
"""


def _ensure_event_exists(cur: Any, event_id: str) -> None:
    cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
    if not cur.fetchone():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Event not found.",
        )


@router.get("/{event_id}/leaderboard", response_model=LeaderboardResponse)
def get_event_leaderboard(
    event_id: str,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LeaderboardResponse:
    with conn.cursor() as cur:
        _ensure_event_exists(cur, event_id)
        cur.execute(_LEADERBOARD_QUERY, (event_id, event_id))
        raw_rows = cur.fetchall()

    anonymous_user_ids = {
        str(row["user_id"]) for row in raw_rows if is_anonymous_on_leaderboard(row)
    }
    ranked = anonymize_leaderboard_entries(
        compute_leaderboard_standing(raw_rows),
        anonymous_user_ids,
    )
    return LeaderboardResponse(
        event_id=event_id,
        entries=[LeaderboardEntryOut.model_validate(entry) for entry in ranked],
    )