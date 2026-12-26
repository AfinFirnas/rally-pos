"""Session tokens: issue, verify, sign out and end other sessions.

A session is an HS256 JWT carrying the user id (`sub`) and a unique `jti`.
Roles in the token are informational only: every request re-reads the user
and roles from the database (authenticate_token).

Ways a still-unexpired token stops working:
    logout             its `jti` goes to public.revoked_tokens (migration 010)
    password change    users.tokens_valid_after rejects anything issued earlier
    unlocking          a Cashier Mode session dies with its lock (cashier.py)
"""

from __future__ import annotations

import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from fastapi import HTTPException, status
from psycopg import Connection, errors as pg_errors

from ..config import settings
from . import cashier, users_repo

logger = logging.getLogger("rallypos.security")

SESSION_REVOKED_MESSAGE = "This session has been signed out. Please sign in again."
CASHIER_SESSION_ENDED_MESSAGE = "This Cashier Mode session has ended. Please sign in again."

# Per-process copy of signed-out token ids: applies a logout immediately and is
# the only record before migration 010 (public.revoked_tokens) is applied.
_REVOKED_JTIS: set[str] = set()
_MIGRATION_010_WARNED = False


def unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


# ----------------------------------------------------------------------------
# Issue & decode
# ----------------------------------------------------------------------------


def session_expiry(now: datetime) -> datetime:
    return now + timedelta(minutes=settings.jwt_expire_minutes)


def _encode_session(claims: dict[str, Any], now: datetime) -> str:
    payload = {
        **claims,
        "jti": secrets.token_hex(12),
        "iat": int(now.timestamp()),
        "exp": int(session_expiry(now).timestamp()),
    }
    return jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)


def create_access_token(user: dict[str, Any], *, now: datetime | None = None) -> str:
    return _encode_session(
        {
            "sub": str(user["id"]),
            "email": user["email"],
            # Informational only: every request re-reads roles from the database.
            "roles": list(user.get("roles") or []),
        },
        now or datetime.now(timezone.utc),
    )


def create_cashier_token(user_id: Any, *, lock_id: str, event_id: Any, brand_id: Any, now: datetime) -> str:
    """A session that only works for one booth, and only while its lock exists."""
    claims = cashier.session_claims(lock_id=lock_id, event_id=event_id, brand_id=brand_id)
    return _encode_session({"sub": str(user_id), **claims}, now)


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
        raise unauthorized("Session expired. Please sign in again.") from exc
    except jwt.InvalidTokenError as exc:
        raise unauthorized("Invalid authentication token.") from exc
    # Keyed by jti, never by the raw string: a re-encoded copy of a signed-out
    # token (same claims, different bytes) must stay signed out.
    if str(payload["jti"]) in _REVOKED_JTIS:
        raise unauthorized(SESSION_REVOKED_MESSAGE)
    return payload


# ----------------------------------------------------------------------------
# Authenticate a request
# ----------------------------------------------------------------------------


def authenticate_token(
    conn: Connection[dict[str, Any]], token: str, *, allow_cashier: bool = False
) -> dict[str, Any]:
    """Resolve a bearer token to its user (with roles), or raise 401.

    Rejects bad signatures, expired tokens, signed-out tokens (POST
    /api/auth/logout) and tokens issued before the account's last password
    change.

    A session in Cashier Mode is 403 CASHIER_MODE_LOCKED unless the caller
    allows it. An allowed one comes back without organizer powers and with the
    booth it is locked to under "cashier": the caller must check that scope.
    """
    payload = decode_access_token(token)
    if _jti_revoked_in_db(conn, str(payload["jti"])):
        raise unauthorized(SESSION_REVOKED_MESSAGE)
    user = users_repo.find_by_id(conn, str(payload["sub"]))
    if not user:
        raise unauthorized("Authenticated user no longer exists.")
    if _issued_before_cutoff(payload, user):
        raise unauthorized(SESSION_REVOKED_MESSAGE)
    # Never issued to one, so this is a second lock on the same door.
    if not users_repo.is_email_verified(user):
        raise unauthorized("Verify your email first. Please sign in again.")
    if not cashier.is_cashier_session(payload):
        return user
    scope = cashier.find_scope(conn, payload, user["id"])
    if scope is None:
        raise unauthorized(CASHIER_SESSION_ENDED_MESSAGE)
    if not allow_cashier:
        raise cashier.cashier_locked()
    return cashier.as_cashier(user, scope)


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


# ----------------------------------------------------------------------------
# Sign out
# ----------------------------------------------------------------------------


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
                users_repo.set_tokens_valid_after(cur, user_id, cutoff)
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
