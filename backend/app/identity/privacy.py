"""Leaderboard privacy (Phase 5): users may hide their handle and photo.

The flag is set from the account settings (PATCH /api/auth/me) and read by
the leaderboards and TV displays, which call these helpers after ranking.
"""

from __future__ import annotations

from typing import Any, Iterable

# What public leaderboards / TV displays show for users who opted out.
ANONYMOUS_HANDLE = "Anonymous"


def is_anonymous_on_leaderboard(row: dict[str, Any]) -> bool:
    """Rows from databases without migration 003 have no flag: treat as visible."""
    return bool(row.get("anonymous_leaderboard") or False)


def anonymize_leaderboard_entries(
    ranked: Iterable[dict[str, Any]],
    anonymous_user_ids: set[str],
) -> list[dict[str, Any]]:
    """Replace the handle (and hide the photo) of opted-out users after ranking.

    Ranking happens first (it tie-breaks on the real handle) so standings never
    depend on who is anonymous.
    """
    result: list[dict[str, Any]] = []
    for entry in ranked:
        if str(entry["user_id"]) in anonymous_user_ids:
            # The photo would identify them just as well as the handle.
            entry = {**entry, "username": ANONYMOUS_HANDLE, "avatar_url": None}
        result.append(entry)
    return result
