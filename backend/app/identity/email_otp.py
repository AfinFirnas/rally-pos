"""One-time codes that prove who reads an email address (Phase 21).

    issue_code     a new 6-digit code; every earlier one stops working
    redeem_code    check a code; the right one verifies the account, once

A code has a purpose, to verify an email or to reset a password (Phase 23), and
is worthless for the other one.

Only HMAC-SHA256(server secret, "email:purpose:code") is stored. A code lives
10 minutes and dies on the 5th wrong guess.

A verification token names the sign-up a browser is working on. Without it,
somebody could register your address again with a password of their own while
your code is on its way, and your code would confirm their account.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Any, NamedTuple

import jwt
from psycopg import Cursor

from ..config import settings
from . import users_repo
from .roles import attach_roles_one

Row = dict[str, Any]

VERIFY_EMAIL = "verify_email"
RESET_PASSWORD = "reset_password"
OTP_DIGITS = 6
OTP_TTL = timedelta(minutes=10)
OTP_MAX_ATTEMPTS = 5
RESEND_COOLDOWN_SECONDS = 60

VERIFICATION_TOKEN_TTL = timedelta(hours=24)
_VERIFICATION_AUDIENCE = "rallypos:email-verification"

MIGRATION_019_MISSING = (
    "Sign-up is not available yet: apply sql/migrations/019_phase21_email_otp_verification.sql."
)
MIGRATION_020_MISSING = (
    "Password reset is not available yet: apply sql/migrations/020_phase23_password_reset_otp.sql."
)


# ----------------------------------------------------------------------------
# Codes
# ----------------------------------------------------------------------------


def generate_otp() -> str:
    return f"{secrets.randbelow(10**OTP_DIGITS):0{OTP_DIGITS}d}"


def _derived_key(purpose: str) -> bytes:
    """From JWT_SECRET, but useless for forging session tokens."""
    return hmac.new(settings.jwt_secret.encode(), f"email-otp:{purpose}".encode(), hashlib.sha256).digest()


def hash_otp(email: str, otp: str, purpose: str = VERIFY_EMAIL) -> str:
    return hmac.new(_derived_key("code"), f"{email}:{purpose}:{otp}".encode(), hashlib.sha256).hexdigest()


def _lock_user(cur: Cursor[Row], user_id: Any) -> Row | None:
    """Issuing and redeeming for one account take turns."""
    cur.execute("SELECT * FROM public.users WHERE id = %s FOR UPDATE", (user_id,))
    return cur.fetchone()


def issue_code(cur: Cursor[Row], user: Row, purpose: str = VERIFY_EMAIL) -> str:
    """Store a new code for the account's address and return it for sending."""
    email = str(user["email"]).lower()
    _lock_user(cur, user["id"])
    cur.execute(
        """
        UPDATE public.email_otp_codes SET consumed_at = NOW()
        WHERE (user_id = %s OR email = %s) AND purpose = %s AND consumed_at IS NULL
        """,
        (user["id"], email, purpose),
    )
    otp = generate_otp()
    cur.execute(
        """
        INSERT INTO public.email_otp_codes (user_id, email, purpose, code_hash, max_attempts, expires_at)
        VALUES (%s, %s, %s, %s, %s, NOW() + %s)
        """,
        (user["id"], email, purpose, hash_otp(email, otp, purpose), OTP_MAX_ATTEMPTS, OTP_TTL),
    )
    cur.execute("DELETE FROM public.email_otp_codes WHERE expires_at < NOW() - INTERVAL '1 day'")
    return otp


def cancel_codes(cur: Cursor[Row], user_id: Any, purpose: str = VERIFY_EMAIL) -> None:
    """The email never left: its code must not look like one that did."""
    cur.execute(
        """
        UPDATE public.email_otp_codes SET consumed_at = NOW()
        WHERE user_id = %s AND purpose = %s AND consumed_at IS NULL
        """,
        (user_id, purpose),
    )


def reset_codes_allowed(cur: Cursor[Row]) -> bool:
    """Whether migration 020 is applied."""
    cur.execute(
        """
        SELECT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = to_regclass('public.email_otp_codes')
              AND conname = 'chk_email_otp_codes_purpose'
              AND pg_get_constraintdef(oid) LIKE '%''reset_password''%'
        ) AS allowed
        """
    )
    return bool(cur.fetchone()["allowed"])


def live_code_age_seconds(cur: Cursor[Row], user_id: Any) -> int | None:
    """Seconds since the code that still works was sent, or None without one."""
    cur.execute(
        """
        SELECT EXTRACT(EPOCH FROM NOW() - created_at)::INT AS age
        FROM public.email_otp_codes
        WHERE user_id = %s AND purpose = %s AND consumed_at IS NULL AND expires_at > NOW()
        ORDER BY created_at DESC
        LIMIT 1
        """,
        (user_id, VERIFY_EMAIL),
    )
    row = cur.fetchone()
    return max(0, row["age"]) if row else None


class Outcome(Enum):
    VERIFIED = "verified"
    INVALID = "invalid"
    EXPIRED = "expired"
    LOCKED = "locked"


class Redemption(NamedTuple):
    outcome: Outcome
    user: Row | None = None  # with roles, when verified
    attempts_left: int | None = None


def redeem_code(cur: Cursor[Row], user_id: Any, otp: str, purpose: str = VERIFY_EMAIL) -> Redemption:
    """Check `otp` against the newest code of the account for `purpose`. The
    caller must commit whatever the outcome is: a wrong guess has to stay
    counted. Any code that arrived proves the address, so the account comes
    back verified."""
    user = _lock_user(cur, user_id)
    if user is None:
        return Redemption(Outcome.INVALID)
    cur.execute(
        """
        SELECT *, expires_at <= NOW() AS expired FROM public.email_otp_codes
        WHERE user_id = %s AND purpose = %s
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
        """,
        (user_id, purpose),
    )
    code = cur.fetchone()
    email = str(user["email"]).lower()
    if code is None or code["email"] != email:
        return Redemption(Outcome.INVALID)
    if code["attempts"] >= code["max_attempts"]:
        return Redemption(Outcome.LOCKED)
    if code["consumed_at"] is not None:
        return Redemption(Outcome.INVALID)
    if code["expired"]:
        return Redemption(Outcome.EXPIRED)

    if not hmac.compare_digest(hash_otp(email, otp, purpose).encode(), str(code["code_hash"]).encode()):
        cur.execute(
            """
            UPDATE public.email_otp_codes
            SET attempts = attempts + 1,
                consumed_at = CASE WHEN attempts + 1 >= max_attempts THEN NOW() END
            WHERE id = %s
            RETURNING max_attempts - attempts AS attempts_left
            """,
            (code["id"],),
        )
        left = cur.fetchone()["attempts_left"]
        return Redemption(Outcome.INVALID if left > 0 else Outcome.LOCKED, attempts_left=left)

    cur.execute(
        """
        UPDATE public.email_otp_codes SET consumed_at = NOW()
        WHERE id = %s AND consumed_at IS NULL AND expires_at > NOW() AND attempts < max_attempts
        RETURNING id
        """,
        (code["id"],),
    )
    if cur.fetchone() is None:
        return Redemption(Outcome.INVALID)
    return Redemption(Outcome.VERIFIED, user=attach_roles_one(cur, users_repo.mark_email_verified(cur, user_id)))


# ----------------------------------------------------------------------------
# Verification token
# ----------------------------------------------------------------------------


def create_verification_token(user_id: Any, *, now: datetime | None = None) -> str:
    """Names one waiting account. It signs nobody in."""
    now = now or datetime.now(timezone.utc)
    claims = {
        "aud": _VERIFICATION_AUDIENCE,
        "sub": str(user_id),
        "iat": int(now.timestamp()),
        "exp": int((now + VERIFICATION_TOKEN_TTL).timestamp()),
    }
    return jwt.encode(claims, _derived_key("token"), algorithm="HS256")


def verification_token_user_id(token: str) -> str | None:
    try:
        claims = jwt.decode(
            token,
            _derived_key("token"),
            algorithms=["HS256"],
            audience=_VERIFICATION_AUDIENCE,
            options={"require": ["aud", "sub", "exp"]},
        )
    except jwt.InvalidTokenError:
        return None
    return str(claims["sub"])
