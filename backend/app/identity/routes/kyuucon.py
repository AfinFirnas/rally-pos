"""Phase 15: "Continue with KYUUCON" SSO (OAuth 2.0 + OIDC, Code + PKCE S256).

    GET  /kyuucon/config    should the SPA show the button?
    POST /kyuucon/start     where the browser goes to sign in with KYUUCON
    GET  /kyuucon/callback  KYUUCON -> SPA, with a login ticket or onboarding token
    POST /kyuucon/session   login ticket -> RallyPOS session
    POST /kyuucon/complete  onboarding token + display name -> new account + session
"""

from __future__ import annotations

from typing import Any
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import RedirectResponse
from psycopg import Connection, errors as pg_errors
from starlette.concurrency import run_in_threadpool

from ... import limits, rate_limit
from ...api_error import ApiError
from ...config import settings
from ...database import DbScope, get_db, get_db_scope
from ...schemas import (
    AuthResponse,
    KyuuconCompleteRequest,
    KyuuconSessionRequest,
    KyuuconSsoConfigResponse,
    KyuuconStartRequest,
    KyuuconStartResponse,
    VerificationRequiredResponse,
)
from .. import users_repo
from ..display_names import DISPLAY_NAME_TAKEN
from ..emails import normalize_new_email
from ..kyuucon import service as sso_service
from ..kyuucon.errors import (
    ALREADY_REGISTERED_MESSAGE,
    MIGRATION_013_MISSING,
    ONBOARDING_INVALID_MESSAGE,
    SSO_CANCELLED_MESSAGE,
    SSO_DISABLED_MESSAGE,
    SSO_FAILED_MESSAGE,
    TICKET_INVALID_MESSAGE,
    SsoError,
)
from .common import EMAIL_TAKEN, conflict, conflict_from_unique_violation, session_response
from .verification import (
    OutgoingCode,
    email_not_verified,
    migration_019_missing,
    new_code,
    require_email_service,
    send_and_describe,
    take_send_slot,
)

router = APIRouter(prefix="/kyuucon")

KYUUCON_COMPLETE_PATH = "/auth/kyuucon/complete"
NO_STORE_HEADERS = {"Cache-Control": "no-store", "Pragma": "no-cache", "Referrer-Policy": "no-referrer"}


def _spa_redirect(fragment: dict[str, str]) -> RedirectResponse:
    """Back to the SPA. Tickets ride in the #fragment: never sent to a server,
    never in access logs or Referer headers."""
    url = f"{settings.kyuucon_sso.frontend_url}{KYUUCON_COMPLETE_PATH}#{urlencode(fragment)}"
    return RedirectResponse(url, status_code=status.HTTP_303_SEE_OTHER, headers=NO_STORE_HEADERS)


def _require_sso_enabled() -> None:
    if not settings.kyuucon_sso.enabled:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=SSO_DISABLED_MESSAGE)


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


@router.get("/config", response_model=KyuuconSsoConfigResponse)
def kyuucon_config() -> KyuuconSsoConfigResponse:
    sso = settings.kyuucon_sso
    return KyuuconSsoConfigResponse(enabled=sso.enabled, mode="mock" if sso.mode == "mock" else "live")


@router.post("/start", response_model=KyuuconStartResponse)
def kyuucon_start(
    payload: KyuuconStartRequest,
    request: Request,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> KyuuconStartResponse:
    """Begin a KYUUCON sign-in: store a single-use state + PKCE verifier
    (5 minutes) and return KYUUCON's authorize screen for this browser."""
    _require_sso_enabled()
    rate_limit.take(conn, limits.SSO_START_ADDRESS.key(rate_limit.client_ip(request)))
    try:
        login = sso_service.create_login_state(conn, payload.redirect, browser_secret=payload.browser_secret)
    except SsoError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return KyuuconStartResponse(authorize_url=sso_service.build_authorize_url(settings.kyuucon_sso, login))


@router.get("/callback")
def kyuucon_callback(
    code: str | None = Query(default=None, max_length=2048),
    state: str | None = Query(default=None, max_length=256),
    error: str | None = Query(default=None, max_length=128),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> RedirectResponse:
    """KYUUCON's redirect target. Validates and consumes `state`, exchanges the
    code server-side, then either signs the user in (known `sub`, or a verified
    email of an unlinked account) or starts the 1-step username onboarding."""
    sso = settings.kyuucon_sso
    if not sso.enabled:
        return _spa_redirect({"error": SSO_DISABLED_MESSAGE})
    try:
        # Always consume the state first, so it can never be replayed.
        login = sso_service.consume_login_state(conn, state)
        if error:
            raise SsoError(SSO_CANCELLED_MESSAGE if error == "access_denied" else SSO_FAILED_MESSAGE)
        if not code:
            raise SsoError(SSO_FAILED_MESSAGE)
        identity = sso_service.exchange_code(sso, code=code, login=login)
        resolution = sso_service.resolve_account(conn, identity, browser=login.browser_hash)
    except SsoError as exc:
        return _spa_redirect({"error": str(exc)})

    if resolution.kind == "session" and resolution.user is not None:
        ticket = sso_service.issue_login_ticket(resolution.user["id"], browser=login.browser_hash)
        fragment = {"login_ticket": ticket, "next": login.redirect_to}
        if resolution.linked_existing:
            fragment["linked"] = "1"
        return _spa_redirect(fragment)
    return _spa_redirect({"onboarding_token": resolution.onboarding_token or "", "next": login.redirect_to})


@router.post("/session", response_model=AuthResponse)
async def kyuucon_session(
    payload: KyuuconSessionRequest,
    request: Request,
    db: DbScope = Depends(get_db_scope),
) -> AuthResponse:
    """Redeem the single-use, 2-minute login ticket from the callback for a
    normal RallyPOS session token (KYUUCON's own access token is not used).
    403 EMAIL_NOT_VERIFIED while the account waits for its emailed code."""
    _require_sso_enabled()
    user = await run_in_threadpool(_redeem_login_ticket, db, payload)
    if not users_repo.is_email_verified(user):
        raise await email_not_verified(db, user, rate_limit.client_ip(request))
    return session_response(user)


def _redeem_login_ticket(db: DbScope, payload: KyuuconSessionRequest) -> dict[str, Any]:
    try:
        claims = sso_service.decode_login_ticket(payload.login_ticket)
        sso_service.require_same_browser(claims, payload.browser_secret, TICKET_INVALID_MESSAGE)
    except SsoError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    with db() as conn, conn.transaction():
        if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
            raise _unauthorized(TICKET_INVALID_MESSAGE)
        with conn.cursor() as cur:
            try:
                user = users_repo.fetch_by_id(cur, str(claims["sub"]))
            except pg_errors.DataError as exc:
                raise _unauthorized(TICKET_INVALID_MESSAGE) from exc
    if not user:
        raise _unauthorized(TICKET_INVALID_MESSAGE)
    return user


@router.post(
    "/complete",
    response_model=AuthResponse | VerificationRequiredResponse,
    status_code=status.HTTP_201_CREATED,
)
async def kyuucon_complete(
    payload: KyuuconCompleteRequest,
    request: Request,
    db: DbScope = Depends(get_db_scope),
) -> AuthResponse | VerificationRequiredResponse:
    """Finish a first KYUUCON sign-in: pick a unique display name (Phase 14
    rule, 409 when taken) and create the Visitor account bound to the KYUUCON
    `sub`. The onboarding token works once.

    With an address KYUUCON verified, this answers a RallyPOS session. Any
    other address gets a code first, like a normal sign-up."""
    _require_sso_enabled()
    try:
        claims = sso_service.decode_onboarding_token(payload.onboarding_token)
        sso_service.require_same_browser(claims, payload.browser_secret, ONBOARDING_INVALID_MESSAGE)
    except SsoError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    try:
        user, outgoing = await run_in_threadpool(
            _create_kyuucon_account, db, payload, claims, rate_limit.client_ip(request)
        )
    except pg_errors.UniqueViolation as exc:
        raise conflict_from_unique_violation(exc, otherwise=ALREADY_REGISTERED_MESSAGE) from exc
    except pg_errors.UndefinedTable as exc:
        raise migration_019_missing() from exc
    except pg_errors.UndefinedColumn as exc:
        if "email_verified_at" in str(exc):
            raise migration_019_missing() from exc
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_013_MISSING) from exc
    if outgoing is None:
        return session_response(user)
    return await send_and_describe(db, outgoing)


def _create_kyuucon_account(
    db: DbScope, payload: KyuuconCompleteRequest, claims: dict[str, Any], address: str
) -> tuple[dict[str, Any], OutgoingCode | None]:
    sub, display_name = str(claims["sub"]), payload.display_name
    with db() as conn:
        with conn.transaction(), conn.cursor() as cur:
            verified = sso_service.verified_email(claims)
            if verified and users_repo.email_taken(cur, verified):
                verified = None  # another account's address: it stays that account's
            email = verified or payload.email or _claimed_email(claims)
            _require_new(cur, sub=sub, display_name=display_name, email=email)
        if not verified:
            require_email_service()
            take_send_slot(conn, email, address)

        with conn.transaction(), conn.cursor() as cur:
            users_repo.drop_unverified_sign_ups(cur, email)
            _require_new(cur, sub=sub, display_name=display_name, email=email)
            # Spent only if the account is really created (same transaction).
            if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
                raise _unauthorized(ONBOARDING_INVALID_MESSAGE)
            users_repo.free_abandoned_display_name(cur, display_name)
            user = users_repo.insert_visitor(
                cur,
                email=email,
                username=display_name,
                password_hash=sso_service.KYUUCON_PASSWORD_SENTINEL,
                email_verified=verified is not None,
                kyuucon_sub=sub,
            )
            return user, None if verified else new_code(cur, user)


def _claimed_email(claims: dict[str, Any]) -> str:
    """The address KYUUCON knows but did not verify; 422 asks for one instead."""
    try:
        return normalize_new_email(str(claims.get("email") or ""))
    except ValueError as exc:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "EMAIL_REQUIRED", "Enter your email address to continue."
        ) from exc


def _require_new(cur: Any, *, sub: str, display_name: str, email: str) -> None:
    if users_repo.find_by_kyuucon_sub(cur, sub):
        raise conflict(ALREADY_REGISTERED_MESSAGE)
    if users_repo.email_taken(cur, email):
        raise ApiError(status.HTTP_409_CONFLICT, "EMAIL_TAKEN", EMAIL_TAKEN)
    if users_repo.display_name_taken(cur, display_name, except_unverified_email=email):
        raise conflict(DISPLAY_NAME_TAKEN)
