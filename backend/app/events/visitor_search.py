"""POS visitor search by name (Phase 23).

A booth may look for the person in front of it, not read out the guest list:
at least 3 characters, at most 10 people. People who chose to be anonymous are
found by their code only, and only organizers can search by part of a code.
"""

from __future__ import annotations

import re
from typing import Any

from psycopg import Cursor

from .attendance import is_user_qr

Row = dict[str, Any]

MIN_QUERY_LENGTH = 3
MAX_RESULTS = 10

_FULL_PASS_CODE = re.compile(r"EV-[0-9A-Z]{6}")


def is_full_code(query: str) -> bool:
    """A whole pass code or User QR, typed or pasted: no search needed."""
    code = query.strip().upper()
    return is_user_qr(code) or _FULL_PASS_CODE.fullmatch(code) is not None


def _like(text: str) -> str:
    """`text` for LIKE, where % and _ mean themselves."""
    return re.sub(r"([\\%_])", r"\\\1", text)


def search_visitors(cur: Cursor[Row], *, event_id: Any, query: str, as_organizer: bool) -> list[Row]:
    """The passes (plus `username`) whose holder's name contains `query`,
    names that start with it first."""
    text = _like(query.strip().lower())
    cur.execute(
        """
        SELECT ep.*, u.username
        FROM public.event_participants ep
        JOIN public.users u ON u.id = ep.user_id
        WHERE ep.event_id = %(event_id)s
          AND CASE WHEN %(as_organizer)s
                   THEN LOWER(u.username) LIKE %(contains)s OR LOWER(ep.qr_code) LIKE %(contains)s
                   ELSE LOWER(u.username) LIKE %(contains)s
                        -- to_jsonb: the column comes with migration 003
                        AND NOT COALESCE((to_jsonb(u) ->> 'anonymous_leaderboard')::BOOLEAN, FALSE)
              END
        ORDER BY LOWER(u.username) LIKE %(starts)s DESC, LOWER(u.username), ep.id
        LIMIT %(limit)s
        """,
        {
            "event_id": event_id,
            "as_organizer": as_organizer,
            "contains": f"%{text}%",
            "starts": f"{text}%",
            "limit": MAX_RESULTS,
        },
    )
    return cur.fetchall()
