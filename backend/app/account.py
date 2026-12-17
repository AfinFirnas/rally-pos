"""Phase 5 account & privacy rules shared by the auth and leaderboard routers.

Everything here is pure (no database, no FastAPI request state) so it can be
unit tested directly; the routers only add the SQL around it.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

DISPLAY_NAME_MIN_LENGTH = 2
DISPLAY_NAME_MAX_LENGTH = 32
NEW_PASSWORD_MIN_LENGTH = 8
NEW_PASSWORD_MAX_LENGTH = 128

# What public leaderboards / TV displays show for users who opted out.
ANONYMOUS_HANDLE = "Anonymous"
# Handles nobody may switch to: they would impersonate the anonymous label.
RESERVED_DISPLAY_NAMES = frozenset({"anonymous"})

# Accounts created through an external identity provider (e.g. Google) store a
# sentinel instead of a hash. They have no password to verify or change.
EXTERNAL_AUTH_HASH_PREFIXES = ("OAUTH_", "GOOGLE_", "SUPABASE_AUTH_MANAGED")

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
_WHITESPACE_RUN = re.compile(r"\s+")


def normalize_display_name(raw: str) -> str:
    """Trim, collapse inner whitespace and validate a new display name / handle.

    Raises ValueError with a user-facing message when the name is not allowed.
    """
    name = _WHITESPACE_RUN.sub(" ", raw).strip()
    if _CONTROL_CHARS.search(name):
        raise ValueError("Display name cannot contain control characters.")
    if len(name) < DISPLAY_NAME_MIN_LENGTH or len(name) > DISPLAY_NAME_MAX_LENGTH:
        raise ValueError(
            f"Display name must be {DISPLAY_NAME_MIN_LENGTH}-{DISPLAY_NAME_MAX_LENGTH} characters."
        )
    if name.casefold() in RESERVED_DISPLAY_NAMES:
        raise ValueError(f'"{name}" is reserved. Choose a different display name.')
    return name


DISPLAY_NAME_TAKEN = "Display name is already taken."


def display_name_key(name: str) -> str:
    """The value idx_users_display_name_lower compares: LOWER(TRIM(username)).

    Python's lower() matches PostgreSQL LOWER() for the names people type here;
    the SQL checks use LOWER(TRIM(...)) directly so the index stays the judge.
    """
    return name.strip().lower()


def display_name_format_error(raw: str) -> str | None:
    """None when `raw` is an acceptable display name, else the user-facing reason."""
    try:
        normalize_display_name(raw)
    except ValueError as exc:
        return str(exc)
    return None


def account_has_password(stored_hash: str | None) -> bool:
    """False for accounts that only sign in through an external provider."""
    if not stored_hash:
        return False
    return not stored_hash.startswith(EXTERNAL_AUTH_HASH_PREFIXES)


def validate_new_password(current_password: str, new_password: str) -> None:
    """Rules for the replacement password. Raises ValueError with a user-facing message."""
    if len(new_password) < NEW_PASSWORD_MIN_LENGTH:
        raise ValueError(f"New password must be at least {NEW_PASSWORD_MIN_LENGTH} characters.")
    if len(new_password) > NEW_PASSWORD_MAX_LENGTH:
        raise ValueError(f"New password must be at most {NEW_PASSWORD_MAX_LENGTH} characters.")
    if not new_password.strip():
        raise ValueError("New password cannot be only spaces.")
    if new_password == current_password:
        raise ValueError("New password must be different from your current password.")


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
