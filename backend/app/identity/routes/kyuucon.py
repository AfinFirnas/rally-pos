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

from ... import limits, rate_limit
from ...config import settings
from ...database import get_db
from ...schemas import (
    AuthResponse,
    KyuuconCompleteRequest,
    KyuuconSessionRequest,
    KyuuconSsoConfigResponse,
    KyuuconStartRequest,
    KyuuconStartResponse,
)
from .. import users_repo
from ..display_names import DISPLAY_NAME_TAKEN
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
from .common import conflict, conflict_from_unique_violation, session_response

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
def kyuucon_session(
    payload: KyuuconSessionRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    """Redeem the single-use, 2-minute login ticket from the callback for a
    normal RallyPOS session token (KYUUCON's own access token is not used)."""
    _require_sso_enabled()
    try:
        claims = sso_service.decode_login_ticket(payload.login_ticket)
        sso_service.require_same_browser(claims, payload.browser_secret, TICKET_INVALID_MESSAGE)
    except SsoError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    with conn.transaction():
        if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
            raise _unauthorized(TICKET_INVALID_MESSAGE)
        with conn.cursor() as cur:
            try:
                user = users_repo.fetch_by_id(cur, str(claims["sub"]))
            except pg_errors.DataError as exc:
                raise _unauthorized(TICKET_INVALID_MESSAGE) from exc
    if not user:
        raise _unauthorized(TICKET_INVALID_MESSAGE)
    return session_response(user)


@router.post("/complete", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def kyuucon_complete(
    payload: KyuuconCompleteRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    """Finish a first KYUUCON sign-in: pick a unique display name (Phase 14
    rule, 409 when taken), create the Visitor account bound to the KYUUCON
    `sub` and return a RallyPOS session. The onboarding token works once."""
    _require_sso_enabled()
    try:
        claims = sso_service.decode_onboarding_token(payload.onboarding_token)
        sso_service.require_same_browser(claims, payload.browser_secret, ONBOARDING_INVALID_MESSAGE)
    except SsoError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    sub = str(claims["sub"])
    display_name = payload.display_name

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if users_repo.find_by_kyuucon_sub(cur, sub):
                    raise conflict(ALREADY_REGISTERED_MESSAGE)
                if users_repo.display_name_taken(cur, display_name):
                    raise conflict(DISPLAY_NAME_TAKEN)
                # Spent only if the account is really created (same transaction).
                if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
                    raise _unauthorized(ONBOARDING_INVALID_MESSAGE)
                user = users_repo.insert_visitor(
                    cur,
                    email=sso_service.email_for_new_account(cur, claims),
                    username=display_name,
                    password_hash=sso_service.KYUUCON_PASSWORD_SENTINEL,
                    kyuucon_sub=sub,
                )
    except pg_errors.UniqueViolation as exc:
        raise conflict_from_unique_violation(exc, otherwise=ALREADY_REGISTERED_MESSAGE) from exc
    except pg_errors.UndefinedColumn as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_013_MISSING) from exc

    return session_response(user)
