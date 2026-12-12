from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from psycopg import Connection, errors as pg_errors

from .config import settings
from .database import get_db
from .roles import attach_roles_one, is_merchant, is_organizer

logger = logging.getLogger("rallypos.security")

_bearer_scheme = HTTPBearer(auto_error=False)
# Per-process copy of signed-out token ids: applies a logout immediately and is
# the only record before migration 010 (public.revoked_tokens) is applied.
_REVOKED_JTIS: set[str] = set()
_MIGRATION_010_WARNED = False

SESSION_REVOKED_MESSAGE = "This session has been signed out. Please sign in again."


# ============================================================================
# PASSWORD HASHING & VERIFICATION
# ============================================================================


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"pbkdf2_sha256${salt}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    if not stored_hash or not password:
        return False

    if stored_hash.startswith(("DEMO_HASH_", "DEMO_PW_")):
        # Seeded demo accounts: DEMO_HASH_* accepts any password and DEMO_PW_*
        # stores it in clear. Only in a development build with
        # ALLOW_DEMO_LOGIN=1; anywhere else these accounts cannot sign in.
        if not settings.demo_login_enabled:
            return False
        if stored_hash.startswith("DEMO_HASH_"):
            return True
        return hmac.compare_digest(stored_hash, f"DEMO_PW_{password}")

    if stored_hash.startswith("pbkdf2_sha256$"):
        try:
            _, salt, expected_hex = stored_hash.split("$", 2)
        except ValueError:
            return False
        digest = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000
        )
        return hmac.compare_digest(digest.hex(), expected_hex)

    # Unknown format (including OAUTH_* / GOOGLE_* sentinels): never compare the
    # stored value with the typed password as if it were plaintext.
    return False


# ============================================================================
# JWT ISSUE, DECODE & REVOCATION
# ============================================================================


def create_access_token(user: dict[str, Any], *, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    payload = {
        "sub": str(user["id"]),
        "email": user["email"],
        # Informational only: every request re-reads roles from the database.
        "roles": list(user.get("roles") or []),
        "jti": secrets.token_hex(12),
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=settings.jwt_expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


def decode_access_token(token: str) -> dict[str, Any]:
    """Verify signature and expiry only. Use authenticate_token() for requests:
    it also applies logouts and password-change cut-offs."""
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=[settings.jwt_algorithm],
            options={"require": ["sub", "jti", "iat", "exp"]},
        )
    except jwt.ExpiredSignatureError as exc:
        raise _unauthorized("Session expired. Please sign in again.") from exc
    except jwt.InvalidTokenError as exc:
        raise _unauthorized("Invalid authentication token.") from exc
    # Keyed by jti, never by the raw string: a re-encoded copy of a signed-out
    # token (same claims, different bytes) must stay signed out.
    if str(payload["jti"]) in _REVOKED_JTIS:
        raise _unauthorized(SESSION_REVOKED_MESSAGE)
    return payload


# Authentication runs before the route touches the connection, so on an error
# rolling back discards nothing but the failed lookup. (No transaction block on
# purpose: the request keeps its single implicit transaction, as before.)
def _jti_revoked_in_db(conn: Connection[dict[str, Any]], jti: str) -> bool:
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1 FROM public.revoked_tokens WHERE jti = %s", (jti,))
            return cur.fetchone() is not None
    except pg_errors.UndefinedTable:
        conn.rollback()
        _warn_migration_010_missing()
        return False


def _issued_before_cutoff(payload: dict[str, Any], user: dict[str, Any]) -> bool:
    cutoff = user.get("tokens_valid_after")
    if cutoff is None:
        return False
    return int(payload["iat"]) < int(cutoff.timestamp())


def authenticate_token(conn: Connection[dict[str, Any]], token: str) -> dict[str, Any]:
    """Resolve a bearer token to its user (with roles), or raise 401.

    Rejects bad signatures, expired tokens, signed-out tokens (POST
    /api/auth/logout) and tokens issued before the account's last password
    change.
    """
    payload = decode_access_token(token)
    if _jti_revoked_in_db(conn, str(payload["jti"])):
        raise _unauthorized(SESSION_REVOKED_MESSAGE)
    user = _fetch_user_by_id(conn, str(payload["sub"]))
    if not user:
        raise _unauthorized("Authenticated user no longer exists.")
    if _issued_before_cutoff(payload, user):
        raise _unauthorized(SESSION_REVOKED_MESSAGE)
    return user


def revoke_token(conn: Connection[dict[str, Any]], token: str) -> None:
    """Sign one token out for good (until its own expiry). Invalid or already
    expired tokens are ignored: they cannot authenticate anyway."""
    if not token:
        return
    try:
        payload = decode_access_token(token)
    except HTTPException:
        return
    jti = str(payload["jti"])
    _REVOKED_JTIS.add(jti)  # this process, immediately (and fallback before migration 010)
    expires_at = datetime.fromtimestamp(int(payload["exp"]), tz=timezone.utc)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO public.revoked_tokens (jti, user_id, expires_at)
                    SELECT %s, u.id, %s FROM (SELECT %s::UUID AS id) AS ref
                    LEFT JOIN public.users u ON u.id = ref.id
                    ON CONFLICT (jti) DO NOTHING
                    """,
                    (jti, expires_at, str(payload["sub"])),
                )
                cur.execute("DELETE FROM public.revoked_tokens WHERE expires_at < NOW()")
    except pg_errors.UndefinedTable:
        _warn_migration_010_missing()
    except pg_errors.DataError:
        pass  # non-UUID subject: never authenticates (no such user)


def end_other_sessions(conn: Connection[dict[str, Any]], user_id: Any, *, now: datetime) -> bool:
    """Reject every token of this user issued before `now` (whole seconds, as
    in `iat`). Returns False when migration 010 is missing.

    Runs in a savepoint when called inside the caller's transaction, so a
    missing column does not abort it.
    """
    cutoff = datetime.fromtimestamp(int(now.timestamp()), tz=timezone.utc)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "UPDATE public.users SET tokens_valid_after = %s WHERE id = %s",
                    (cutoff, str(user_id)),
                )
    except pg_errors.UndefinedColumn:
        _warn_migration_010_missing()
        return False
    return True


def _warn_migration_010_missing() -> None:
    global _MIGRATION_010_WARNED
    if not _MIGRATION_010_WARNED:
        _MIGRATION_010_WARNED = True
        logger.warning(
            "Migration 010 (sql/migrations/010_session_revocation.sql) is not applied: "
            "logouts are only remembered by this process and password changes do not "
            "end other sessions."
        )


# ============================================================================
# FASTAPI ROLE GUARDS (attendee, booth, organizer)
# ============================================================================


def _fetch_user_by_id(conn: Connection[dict[str, Any]], user_id: str) -> dict[str, Any] | None:
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM public.users WHERE id = %s", (user_id,))
            return attach_roles_one(cur, cur.fetchone())
    except pg_errors.DataError:
        conn.rollback()
        return None  # subject is not a UUID


def get_optional_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> dict[str, Any] | None:
    if credentials is None or not credentials.credentials:
        return None
    return authenticate_token(conn, credentials.credentials)


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> dict[str, Any]:
    if credentials is None or not credentials.credentials:
        raise _unauthorized("Authentication required. Please provide a Bearer token.")
    return authenticate_token(conn, credentials.credentials)


def require_attendee(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Authenticated attendee (any signed-in user)."""
    return user


def require_booth(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Coarse gate: the caller holds the global merchant (or organizer) role.

    NOT an authorization check. Any signed-in user can become a merchant by
    creating a Tenant profile (POST /api/tenants), so every route using this
    guard MUST also verify the caller owns the booth / brand / order it
    touches (or is an organizer). tests/test_security_hardening.py fails for a
    require_booth route that has no ownership check.
    """
    if not is_merchant(user) and not is_organizer(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tenant booth access required. Unlock a booth first.",
        )
    return user


def require_organizer(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Authenticated event organizer (global 'organizer' role)."""
    if not is_organizer(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Organizer permissions required for this operation.",
        )
    return user
