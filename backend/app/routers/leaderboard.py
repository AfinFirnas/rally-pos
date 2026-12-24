from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection

from ..database import get_db
from ..events.repo import event_not_found, require_event
from ..identity.dependencies import get_optional_current_user
from ..identity.privacy import anonymize_leaderboard_entries, is_anonymous_on_leaderboard
from ..identity.roles import is_organizer
from ..sales.rules import compute_leaderboard_standing
from ..sales.scoring import score_participants, scoring_rules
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

# The sales behind the points. Amounts stay on the server.
_SCORED_SALES_QUERY = """
    SELECT id, participant_id, tenant_event_id, actual_amount_idr, multiplier_applied,
           hidden_bounty_bonus_idr, status, created_at
    FROM public.transactions
    WHERE event_id = %s AND status = 'completed' AND participant_id IS NOT NULL
"""


@router.get("/{event_id}/leaderboard", response_model=LeaderboardResponse)
def get_event_leaderboard(
    event_id: str,
    viewer: dict[str, Any] | None = Depends(get_optional_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> LeaderboardResponse:
    with conn.cursor() as cur:
        event = require_event(cur, event_id)
        if event["status"] == "draft" and not is_organizer(viewer):
            raise event_not_found()
        cur.execute(_SCORED_SALES_QUERY, (event_id,))
        points = score_participants(cur.fetchall(), scoring_rules(event))
        cur.execute(_LEADERBOARD_QUERY, (event_id, event_id))
        raw_rows = [{**row, "points": points.get(str(row["participant_id"]), 0)} for row in cur.fetchall()]

    anonymous_user_ids = {
        str(row["user_id"]) for row in raw_rows if is_anonymous_on_leaderboard(row)
    }
    ranked = anonymize_leaderboard_entries(
        compute_leaderboard_standing(raw_rows),
        anonymous_user_ids,
        viewer_id=str(viewer["id"]) if viewer else None,
    )
    return LeaderboardResponse(
        event_id=event_id,
        entries=[LeaderboardEntryOut.model_validate(entry) for entry in ranked],
    )