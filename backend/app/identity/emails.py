"""Rules for an email address typed at registration."""

from __future__ import annotations

import re

EMAIL_MAX_LENGTH = 254
EMAIL_INVALID_MESSAGE = "Enter a valid email address."

# One @, no spaces or control characters, a dotted domain. Whether the mailbox
# exists cannot be checked here.
_EMAIL_RE = re.compile(
    r"[^\s@\"(),:;<>\[\]\\\x00-\x1f\x7f]{1,64}@"
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}"
)
# ".invalid" can never receive mail. RallyPOS stores such addresses for KYUUCON
# accounts without an email, so nobody may register one first.
_RESERVED_SUFFIX = ".invalid"


def normalize_new_email(raw: str) -> str:
    """Trimmed and lower-cased. Raises ValueError with a user-facing message."""
    email = raw.strip().lower()
    if len(email) > EMAIL_MAX_LENGTH or not _EMAIL_RE.fullmatch(email) or email.endswith(_RESERVED_SUFFIX):
        raise ValueError(EMAIL_INVALID_MESSAGE)
    return email
