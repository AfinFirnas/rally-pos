"""Password hashing, verification and the rules for a new password.

Stored formats in users.password_hash:
    pbkdf2_sha256$<salt>$<hex>   a real password
    OAUTH_* / GOOGLE_* / ...     external sign-in only: no password at all
    DEMO_HASH_* / DEMO_PW_*      seeded demo accounts (development only)
"""

from __future__ import annotations

import hashlib
import hmac
import secrets

from ..config import settings

PBKDF2_PREFIX = "pbkdf2_sha256$"
PBKDF2_ITERATIONS = 120_000

NEW_PASSWORD_MIN_LENGTH = 8
NEW_PASSWORD_MAX_LENGTH = 128

# Accounts created through an external identity provider (e.g. Google or
# KYUUCON) store a sentinel instead of a hash. They have no password to verify
# or change.
EXTERNAL_AUTH_HASH_PREFIXES = ("OAUTH_", "GOOGLE_", "SUPABASE_AUTH_MANAGED")

_DEMO_ANY_PASSWORD_PREFIX = "DEMO_HASH_"
_DEMO_CLEARTEXT_PREFIX = "DEMO_PW_"


def _pbkdf2_hex(password: str, salt: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt.encode("utf-8"), PBKDF2_ITERATIONS
    ).hex()


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    return f"{PBKDF2_PREFIX}{salt}${_pbkdf2_hex(password, salt)}"


def verify_password(password: str, stored_hash: str) -> bool:
    if not stored_hash or not password:
        return False

    if stored_hash.startswith((_DEMO_ANY_PASSWORD_PREFIX, _DEMO_CLEARTEXT_PREFIX)):
        return _verify_demo_password(password, stored_hash)

    if stored_hash.startswith(PBKDF2_PREFIX):
        try:
            _, salt, expected_hex = stored_hash.split("$", 2)
        except ValueError:
            return False
        return hmac.compare_digest(_pbkdf2_hex(password, salt), expected_hex)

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
