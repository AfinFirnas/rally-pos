from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection

from ..identity.privacy import anonymize_leaderboard_entries, is_anonymous_on_leaderboard
from ..database import get_db
from ..sales.rules import compute_leaderboard_standing
from ..schemas import LeaderboardEntryOut, LeaderboardResponse

router = APIRouter(prefix="/api/events", tags=["leaderboard"])


@router.get("/{event_id}/leaderboard", response_model=LeaderboardResponse)
def get_event_leaderboard(
    event_id: str,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LeaderboardResponse:
    with conn.cursor() as cur:
        cur.execute("SELECT id FROM public.events WHERE id = %s", (event_id,))
        if not cur.fetchone():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Event not found.",
            )

        # Privacy rules: NEVER select or return actual_spent_idr on the public
        # leaderboard, and show "Anonymous" for users who opted out.
        # anonymous_leaderboard / avatar_url are read through to_jsonb(u) so this
        # query keeps working (everyone visible, no photos) on databases where
        # migrations 003 / 004 have not been applied yet.
        cur.execute(
            """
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
                (
                    SELECT COUNT(*)::INT
                    FROM public.stamps s
                    WHERE s.event_id = ep.event_id
                      AND s.participant_id = ep.id
                ) AS stamps_count
            FROM public.event_participants ep
            JOIN public.users u ON u.id = ep.user_id
            WHERE ep.event_id = %s
            """,
            (event_id,),
        )
        raw_rows = cur.fetchall()

    anonymous_user_ids = {str(r["user_id"]) for r in raw_rows if is_anonymous_on_leaderboard(r)}
    ranked = anonymize_leaderboard_entries(
        compute_leaderboard_standing(raw_rows), anonymous_user_ids
    )
    return LeaderboardResponse(
        event_id=event_id,
        entries=[LeaderboardEntryOut.model_validate(entry) for entry in ranked],
    )
