"""Leaderboard privacy (Phase 5): users may hide their handle and photo.

The flag is set from the account settings (PATCH /api/auth/me) and read by
the leaderboards and TV displays, which call these helpers after ranking.
"""

from __future__ import annotations

import hashlib
import hmac
import uuid
from typing import Any, Iterable

from ..config import settings

# What public leaderboards / TV displays show for users who opted out.
ANONYMOUS_HANDLE = "Anonymous"


def is_anonymous_on_leaderboard(row: dict[str, Any]) -> bool:
    """Rows from databases without migration 003 have no flag: treat as visible."""
    return bool(row.get("anonymous_leaderboard") or False)


def opaque_id(scope: str, real_id: Any) -> str:
    """A stand-in id that is stable within one scope (an event, a supporter
    board) and says nothing about the real one, so the same anonymous person
    cannot be followed from one list to another."""
    digest = hmac.new(settings.jwt_secret.encode(), f"opaque-id:{scope}:{real_id}".encode(), hashlib.sha256)
    return str(uuid.UUID(bytes=digest.digest()[:16], version=4))


def event_person_id(event_id: Any, user_id: Any) -> str:
    """How an anonymous person's user id appears inside one event."""
    return opaque_id(f"event:{event_id}", user_id)


def anonymize_leaderboard_entries(
    ranked: Iterable[dict[str, Any]],
    anonymous_user_ids: set[str],
    viewer_id: str | None = None,
) -> list[dict[str, Any]]:
    """Replace the handle (and hide the photo) of opted-out users after ranking.

    Ranking happens first (it tie-breaks on the real handle) so standings never
    depend on who is anonymous. The board is public, so nobody's account id or
    boosted Rupiah total is on it, except the viewer's own.
    """
    result: list[dict[str, Any]] = []
    for entry in ranked:
        if str(entry["user_id"]) in anonymous_user_ids:
            # The photo would identify them just as well as the handle.
            entry = {**entry, "username": ANONYMOUS_HANDLE, "avatar_url": None}
        if viewer_id is None or str(entry["user_id"]) != viewer_id:
            entry = {
                **entry,
                "user_id": event_person_id(entry["event_id"], entry["user_id"]),
                "leaderboard_idr": 0,
            }
        result.append(entry)
    return result
