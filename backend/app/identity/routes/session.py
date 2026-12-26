"""Password sign-in, registration, demo sign-in, "who am I" and sign-out."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials
from psycopg import Connection, Cursor, errors as pg_errors
from starlette.concurrency import run_in_threadpool

from ... import limits, rate_limit
from ...config import settings
from ...database import DbScope, get_db, get_db_scope
from ...schemas import (
    AuthResponse,
    DemoAuthRequest,
    LoginRequest,
    OkResponse,
    RegisterRequest,
    UserEnvelope,
    VerificationRequiredResponse,
)
from .. import users_repo
from ..cashier import cashier_locked, is_cashier_session
from ..dependencies import bearer_scheme, get_user_or_cashier
from ..display_names import DISPLAY_NAME_TAKEN
from ..passwords import hash_password, needs_rehash, verify_login_password
from ..tokens import decode_access_token, revoke_token
from .common import EMAIL_TAKEN, conflict, conflict_from_unique_violation, session_response, user_envelope
from .verification import (
    OutgoingCode,
    email_not_verified,
    migration_019_missing,
    new_code,
    require_email_service,
    send_and_describe,
    take_send_slot,
)

router = APIRouter()

DEMO_PRESET_USER_IDS = {
    "active_buyer": "20000000-0000-4000-8000-000000000201",
    "merchant": "20000000-0000-4000-8000-000000000101",
    "admin": "20000000-0000-4000-8000-000000000001",
}
# "fresh_buyer" is created on first use instead of seeded.
DEMO_EXPLORER_EMAIL = "demo.explorer@rallypos.id"
DEMO_EXPLORER_USERNAME = "DemoExplorer"
DEMO_EXPLORER_PASSWORD_HASH = "DEMO_HASH_EXPLORER"

# One text for every failure: it must not tell which emails have an account.
LOGIN_FAILED_MESSAGE = "Incorrect email or password."
LOGIN_FAILED_SSO_HINT = " If you use KYUUCON with RallyPOS, continue with KYUUCON instead."


@router.post("/login", response_model=AuthResponse)
async def login(
    payload: LoginRequest,
    request: Request,
    db: DbScope = Depends(get_db_scope),
) -> AuthResponse:
    """403 EMAIL_NOT_VERIFIED, with no session, until the emailed code is entered."""
    address = rate_limit.client_ip(request)
    user = await run_in_threadpool(_check_password, db, payload, address)
    if not users_repo.is_email_verified(user):
        raise await email_not_verified(db, user, address)
    return session_response(user)


def _check_password(db: DbScope, payload: LoginRequest, address: str) -> dict[str, Any]:
    email = payload.email.strip().lower()
    from_here = limits.LOGIN_ACCOUNT_FROM_ADDRESS.key(email, address)
    account = limits.LOGIN_ACCOUNT.key(email)
    everyone_here = limits.LOGIN_ADDRESS.key(address)
    with db() as conn:
        rate_limit.take(conn, from_here, account, everyone_here, message=_login_locked_message)

        with conn.cursor() as cur:
            user = users_repo.find_by_email(cur, email)
        stored_hash = str(user.get("password_hash") or "") if user else None
        if not verify_login_password(payload.password, stored_hash) or not user:
            hint = LOGIN_FAILED_SSO_HINT if settings.kyuucon_sso.enabled else ""
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=LOGIN_FAILED_MESSAGE + hint)

        rate_limit.clear(conn, from_here, account)
        rate_limit.give_back(conn, everyone_here)
        if needs_rehash(stored_hash or ""):
            with conn.transaction(), conn.cursor() as cur:
                users_repo.set_password_hash(cur, user["id"], hash_password(payload.password))
        return user


def _login_locked_message(retry_after: int) -> str:
    return f"Too many sign-in attempts. Please try again in {rate_limit.wait_text(retry_after)}."


@router.post("/register", response_model=VerificationRequiredResponse, status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest,
    request: Request,
    db: DbScope = Depends(get_db_scope),
) -> VerificationRequiredResponse:
    """Create the account and email it a code. There is no session before the
    code is entered (POST /verify-email-otp)."""
    require_email_service()
    try:
        outgoing = await run_in_threadpool(_create_account, db, payload, rate_limit.client_ip(request))
    except (pg_errors.UndefinedColumn, pg_errors.UndefinedTable) as exc:
        raise migration_019_missing() from exc
    return await send_and_describe(db, outgoing)


def _create_account(db: DbScope, payload: RegisterRequest, address: str) -> OutgoingCode:
    email = payload.email  # both trimmed + validated by RegisterRequest
    username = payload.username
    with db() as conn:
        rate_limit.take(conn, limits.REGISTER_ADDRESS.key(address))
        with conn.transaction(), conn.cursor() as cur:
            _require_free(cur, email, username)
        # Counted before the account exists: signing up again and again with
        # somebody else's address must not fill their inbox.
        take_send_slot(conn, email, address)
        password_hash = hash_password(payload.password)
        try:
            with conn.transaction(), conn.cursor() as cur:
                # An earlier sign-up with this address that was never confirmed gives way.
                users_repo.drop_unverified_sign_ups(cur, email)
                _require_free(cur, email, username)
                users_repo.free_abandoned_display_name(cur, username)
                user = users_repo.insert_visitor(
                    cur, email=email, username=username, password_hash=password_hash, email_verified=False
                )
                return new_code(cur, user)
        except pg_errors.UniqueViolation as exc:
            raise conflict_from_unique_violation(exc, otherwise=EMAIL_TAKEN) from exc


def _require_free(cur: Cursor[dict[str, Any]], email: str, username: str) -> None:
    if users_repo.email_taken(cur, email):
        raise conflict(EMAIL_TAKEN)
    if users_repo.display_name_taken(cur, username, except_unverified_email=email):
        raise conflict(DISPLAY_NAME_TAKEN)


@router.post("/demo", response_model=AuthResponse)
def login_demo(
    payload: DemoAuthRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    """One-click sign-in as a seeded demo account (including the organizer).

    Development only: 404 unless APP_ENV is a development environment and
    ALLOW_DEMO_LOGIN=1, so a deployment can never hand out these sessions.
    """
    if not settings.demo_login_enabled:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Demo sign-in is disabled on this server.",
        )
    with conn.transaction():
        with conn.cursor() as cur:
            user = _demo_user(cur, payload.preset)
    return session_response(user)


def _demo_user(cur: Cursor[dict[str, Any]], preset: str) -> dict[str, Any]:
    if preset == "fresh_buyer":
        existing = users_repo.find_by_email(cur, DEMO_EXPLORER_EMAIL)
        if existing:
            return existing
        return users_repo.insert_visitor(
            cur,
            email=DEMO_EXPLORER_EMAIL,
            username=DEMO_EXPLORER_USERNAME,
            password_hash=DEMO_EXPLORER_PASSWORD_HASH,
            email_verified=True,
        )
    user = users_repo.fetch_by_id(cur, DEMO_PRESET_USER_IDS[preset])
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Demo account could not be found. Run seed.sql first.",
        )
    return user


@router.get("/me", response_model=UserEnvelope)
def get_me(current_user: dict[str, Any] = Depends(get_user_or_cashier)) -> UserEnvelope:
    """Who is signed in and, in Cashier Mode, the booth this device is locked to."""
    return user_envelope(current_user)


@router.post("/logout", response_model=OkResponse)
def logout(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> OkResponse:
    if credentials and credentials.credentials:
        if _is_cashier_token(credentials.credentials):
            raise cashier_locked()
        revoke_token(conn, credentials.credentials)
    return OkResponse(ok=True)


def _is_cashier_token(token: str) -> bool:
    try:
        return is_cashier_session(decode_access_token(token))
    except HTTPException:
        return False  # nothing to sign out either way
