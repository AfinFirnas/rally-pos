"""Password hashing, verification and the rules for a new password.

Stored formats in users.password_hash:
    pbkdf2_sha256$<iterations>$<salt>$<hex>   a real password
    pbkdf2_sha256$<salt>$<hex>   the same with 120,000 iterations (before
                                 Phase 18); replaced at the next sign-in
    OAUTH_* / GOOGLE_* / ...     external sign-in only: no password at all
    DEMO_HASH_* / DEMO_PW_*      seeded demo accounts (development only)
"""

from __future__ import annotations

import hashlib
import hmac
import secrets

from ..config import settings

PBKDF2_PREFIX = "pbkdf2_sha256$"
PBKDF2_ITERATIONS = 600_000
_LEGACY_PBKDF2_ITERATIONS = 120_000

NEW_PASSWORD_MIN_LENGTH = 8
NEW_PASSWORD_MAX_LENGTH = 128

# Accounts created through an external identity provider (e.g. Google or
# KYUUCON) store a sentinel instead of a hash. They have no password to verify
# or change.
EXTERNAL_AUTH_HASH_PREFIXES = ("OAUTH_", "GOOGLE_", "SUPABASE_AUTH_MANAGED")

_DEMO_ANY_PASSWORD_PREFIX = "DEMO_HASH_"
_DEMO_CLEARTEXT_PREFIX = "DEMO_PW_"


def _pbkdf2_hex(password: str, salt: str, iterations: int) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations
    ).hex()


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    return f"{PBKDF2_PREFIX}{PBKDF2_ITERATIONS}${salt}${_pbkdf2_hex(password, salt, PBKDF2_ITERATIONS)}"


def _parse_pbkdf2(stored_hash: str) -> tuple[int, str, str] | None:
    """(iterations, salt, hex), or None for any other or a damaged format."""
    if not stored_hash.startswith(PBKDF2_PREFIX):
        return None
    parts = stored_hash.removeprefix(PBKDF2_PREFIX).split("$")
    if len(parts) == 2:
        return _LEGACY_PBKDF2_ITERATIONS, parts[0], parts[1]
    if len(parts) == 3 and parts[0].isascii() and parts[0].isdigit() and 0 < int(parts[0]) <= 10_000_000:
        return int(parts[0]), parts[1], parts[2]
    return None


def needs_rehash(stored_hash: str) -> bool:
    """A real password stored with fewer iterations than today's."""
    parsed = _parse_pbkdf2(stored_hash)
    return parsed is not None and parsed[0] < PBKDF2_ITERATIONS


def verify_login_password(password: str, stored_hash: str | None) -> bool:
    """verify_password() for sign-in: a failure costs the same time whether the
    account exists, has a password at all, or still has an older hash."""
    if verify_password(password, stored_hash or ""):
        return True
    parsed = _parse_pbkdf2(stored_hash or "")
    already_spent = parsed[0] if parsed else 0
    if already_spent < PBKDF2_ITERATIONS:
        _pbkdf2_hex(password, "no-such-account", PBKDF2_ITERATIONS - already_spent)
    return False


def verify_password(password: str, stored_hash: str) -> bool:
    if not stored_hash or not password:
        return False

    if stored_hash.startswith((_DEMO_ANY_PASSWORD_PREFIX, _DEMO_CLEARTEXT_PREFIX)):
        return _verify_demo_password(password, stored_hash)

    parsed = _parse_pbkdf2(stored_hash)
    if parsed is not None:
        iterations, salt, expected_hex = parsed
        return hmac.compare_digest(_pbkdf2_hex(password, salt, iterations).encode(), expected_hex.encode())

    # Unknown format (including OAUTH_* / GOOGLE_* sentinels): never compare the
    # stored value with the typed password as if it were plaintext.
    return False


def _verify_demo_password(password: str, stored_hash: str) -> bool:
    """Seeded demo accounts: DEMO_HASH_* accepts any password and DEMO_PW_*
    stores it in clear. Only in a development build with ALLOW_DEMO_LOGIN=1;
    anywhere else these accounts cannot sign in."""
    if not settings.demo_login_enabled:
        return False
    if stored_hash.startswith(_DEMO_ANY_PASSWORD_PREFIX):
        return True
    return hmac.compare_digest(stored_hash, f"{_DEMO_CLEARTEXT_PREFIX}{password}")


def account_has_password(stored_hash: str | None) -> bool:
    """False for accounts that only sign in through an external provider."""
    if not stored_hash:
        return False
    return not stored_hash.startswith(EXTERNAL_AUTH_HASH_PREFIXES)


def is_locked_demo_account(stored_hash: str | None) -> bool:
    """A seeded demo account where demo sign-in is off: nobody may sign in to
    it, and a password reset must not open it either (its address is made up)."""
    return not settings.demo_login_enabled and (stored_hash or "").startswith(
        (_DEMO_ANY_PASSWORD_PREFIX, _DEMO_CLEARTEXT_PREFIX)
    )


def validate_password_strength(password: str, *, label: str = "Password") -> None:
    """Rules for any password somebody chooses. Raises ValueError with a user-facing message."""
    if len(password) < NEW_PASSWORD_MIN_LENGTH:
        raise ValueError(f"{label} must be at least {NEW_PASSWORD_MIN_LENGTH} characters.")
    if len(password) > NEW_PASSWORD_MAX_LENGTH:
        raise ValueError(f"{label} must be at most {NEW_PASSWORD_MAX_LENGTH} characters.")
    if not password.strip():
        raise ValueError(f"{label} cannot be only spaces.")


def validate_new_password(current_password: str, new_password: str) -> None:
    """Rules for the replacement password. Raises ValueError with a user-facing message."""
    validate_password_strength(new_password, label="New password")
    if new_password == current_password:
        raise ValueError("New password must be different from your current password.")
