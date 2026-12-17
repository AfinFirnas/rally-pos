"""Display-name rules (Phase 5 format rules, Phase 14 uniqueness).

Pure functions: no database and no request state. The "is it taken?" query
lives in users_repo.display_name_taken, which compares LOWER(TRIM(username))
so the unique index idx_users_display_name_lower stays the judge.
"""

from __future__ import annotations

import re

from .privacy import ANONYMOUS_HANDLE

DISPLAY_NAME_MIN_LENGTH = 2
DISPLAY_NAME_MAX_LENGTH = 32
DISPLAY_NAME_TAKEN = "Display name is already taken."

# Handles nobody may switch to: they would impersonate the anonymous label.
RESERVED_DISPLAY_NAMES = frozenset({ANONYMOUS_HANDLE.casefold()})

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
