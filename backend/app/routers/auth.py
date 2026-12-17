from __future__ import annotations

import html
import uuid
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from psycopg import Connection, errors as pg_errors

from ..account import (
    DISPLAY_NAME_TAKEN,
    account_has_password,
    display_name_format_error,
    validate_new_password,
)
from ..config import settings
from ..database import get_db
from ..media import MIGRATION_004_MISSING
from ..roles import BUYER, attach_roles_one, grant_role, is_merchant
from ..schemas import (
    AuthResponse,
    ChangePasswordRequest,
    ChangePasswordResponse,
    DemoAuthRequest,
    DisplayNameAvailabilityResponse,
    KyuuconCompleteRequest,
    KyuuconSessionRequest,
    KyuuconSsoConfigResponse,
    LoginRequest,
    OkResponse,
    RegisterRequest,
    SwitchViewModeRequest,
    UpdateProfileRequest,
    UserEnvelope,
    UserOut,
)
from ..security import (
    create_access_token,
    end_other_sessions,
    get_current_user,
    hash_password,
    revoke_token,
    verify_password,
)
from ..services import kyuucon_sso as sso_service
from ..services.kyuucon_sso import SsoError
from ..void_guard import SlidingWindowLimiter

router = APIRouter(prefix="/api/auth", tags=["auth"])

# Phase 14: the live "already taken" check is public, so cap it per client
# (a debounced form sends a few requests a second at most).
DISPLAY_NAME_CHECK_MAX_REQUESTS = 40
DISPLAY_NAME_CHECK_WINDOW_SECONDS = 60.0
display_name_check_limiter = SlidingWindowLimiter(
    max_failures=DISPLAY_NAME_CHECK_MAX_REQUESTS,
    window_seconds=DISPLAY_NAME_CHECK_WINDOW_SECONDS,
)


def display_name_taken(cur: Any, name: str, exclude_user_id: Any = None) -> bool:
    """Case-insensitive, whitespace-insensitive (idx_users_display_name_lower)."""
    if exclude_user_id is None:
        cur.execute(
            "SELECT 1 FROM public.users WHERE LOWER(TRIM(username)) = LOWER(TRIM(%s)) LIMIT 1",
            (name,),
        )
    else:
        cur.execute(
            """
            SELECT 1 FROM public.users
            WHERE LOWER(TRIM(username)) = LOWER(TRIM(%s)) AND id <> %s
            LIMIT 1
            """,
            (name, exclude_user_id),
        )
    return cur.fetchone() is not None


@router.get("/display-name-available", response_model=DisplayNameAvailabilityResponse)
def display_name_available(
    request: Request,
    name: str = Query(default="", max_length=200),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> DisplayNameAvailabilityResponse:
    """Live sign-up check. Returns only {available, reason}: never an email or id."""
    client_key = request.client.host if request.client else "unknown"
    retry_after = display_name_check_limiter.retry_after(client_key)
    if retry_after is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many display name checks. Please slow down.",
            headers={"Retry-After": str(retry_after)},
        )
    display_name_check_limiter.record_failure(client_key)

    format_error = display_name_format_error(name)
    if format_error is not None:
        return DisplayNameAvailabilityResponse(available=False, reason=format_error)
    with conn.cursor() as cur:
        if display_name_taken(cur, name):
            return DisplayNameAvailabilityResponse(available=False, reason=DISPLAY_NAME_TAKEN)
    return DisplayNameAvailabilityResponse(available=True, reason=None)
_optional_bearer = HTTPBearer(auto_error=False)

DEMO_PRESET_USER_IDS = {
    "active_buyer": "20000000-0000-4000-8000-000000000201",
    "merchant": "20000000-0000-4000-8000-000000000101",
    "admin": "20000000-0000-4000-8000-000000000001",
}


@router.post("/login", response_model=AuthResponse)
def login(
    payload: LoginRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    normalized_email = payload.email.strip().lower()
    with conn.cursor() as cur:
        cur.execute(
            "SELECT * FROM public.users WHERE LOWER(email) = %s LIMIT 1",
            (normalized_email,),
        )
        user = attach_roles_one(cur, cur.fetchone())

    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="No account found with that email. Try Demo Preview or Create Account.",
        )

    if not verify_password(payload.password, user.get("password_hash") or ""):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect password.",
        )

    token = create_access_token(user)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


@router.post("/register", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def register(
    payload: RegisterRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    normalized_email = payload.email.strip().lower()
    clean_username = payload.username  # trimmed + validated by RegisterRequest

    try:
        user = _register_user(conn, normalized_email, clean_username, payload.password)
    except pg_errors.UniqueViolation as exc:
        # Lost a race between the check and the INSERT.
        if "username" in str(exc) or "display_name" in str(exc):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=DISPLAY_NAME_TAKEN) from exc
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists.",
        ) from exc

    token = create_access_token(user)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


def _register_user(
    conn: Connection[dict[str, Any]], normalized_email: str, clean_username: str, password: str
) -> dict[str, Any]:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id FROM public.users WHERE LOWER(email) = %s LIMIT 1",
                (normalized_email,),
            )
            if cur.fetchone():
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="An account with this email already exists.",
                )

            if display_name_taken(cur, clean_username):
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=DISPLAY_NAME_TAKEN)

            new_id = str(uuid.uuid4())
            now = datetime.now(timezone.utc)
            cur.execute(
                """
                INSERT INTO public.users (
                    id, email, username, password_hash, active_view_mode,
                    lifetime_actual_spent_idr, lifetime_sales_idr,
                    events_count, earned_badges, created_at, updated_at
                )
                VALUES (%s, %s, %s, %s, 'buyer', 0, 0, 0, '{}'::TEXT[], %s, %s)
                RETURNING *
                """,
                (new_id, normalized_email, clean_username, hash_password(password), now, now),
            )
            created = cur.fetchone()
            grant_role(cur, user_id=new_id, role=BUYER)
            return attach_roles_one(cur, created)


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
            if payload.preset == "fresh_buyer":
                cur.execute(
                    "SELECT * FROM public.users WHERE LOWER(email) = 'demo.explorer@rallypos.id' LIMIT 1"
                )
                user = cur.fetchone()
                if not user:
                    new_id = str(uuid.uuid4())
                    now = datetime.now(timezone.utc)
                    cur.execute(
                        """
                        INSERT INTO public.users (
                            id, email, username, password_hash, active_view_mode,
                            lifetime_actual_spent_idr, lifetime_sales_idr,
                            events_count, earned_badges, created_at, updated_at
                        )
                        VALUES (%s, 'demo.explorer@rallypos.id', 'DemoExplorer', 'DEMO_HASH_EXPLORER',
                                'buyer', 0, 0, 0, '{}'::TEXT[], %s, %s)
                        RETURNING *
                        """,
                        (new_id, now, now),
                    )
                    user = cur.fetchone()
                    grant_role(cur, user_id=new_id, role=BUYER)
            else:
                target_id = DEMO_PRESET_USER_IDS[payload.preset]
                cur.execute("SELECT * FROM public.users WHERE id = %s LIMIT 1", (target_id,))
                user = cur.fetchone()
                if not user:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Demo account could not be found. Run seed.sql first.",
                    )
            user = attach_roles_one(cur, user)

    token = create_access_token(user)
    return AuthResponse(token=token, user=UserOut.model_validate(user))


@router.get("/me", response_model=UserEnvelope)
def get_me(current_user: dict[str, Any] = Depends(get_current_user)) -> UserEnvelope:
    return UserEnvelope(user=UserOut.model_validate(current_user))


_USERNAME_TAKEN = DISPLAY_NAME_TAKEN
_MIGRATION_003_MISSING = (
    "Leaderboard privacy is not available yet: apply sql/migrations/003_phase5_account_privacy.sql."
)


@router.patch("/me", response_model=UserEnvelope)
def update_me(
    payload: UpdateProfileRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> UserEnvelope:
    """Update the caller's display name (users.username), leaderboard privacy
    and/or profile photo (users.avatar_url; null removes it).

    The JWT only carries the user id, so the existing session stays valid and
    every later request sees the new values.
    """
    assignments: list[str] = []
    params: list[Any] = []
    rename = payload.username is not None and payload.username != current_user["username"]
    if rename:
        assignments.append("username = %s")
        params.append(payload.username)
    if payload.anonymous_leaderboard is not None:
        assignments.append("anonymous_leaderboard = %s")
        params.append(payload.anonymous_leaderboard)
    if payload.avatar_sent and payload.avatar_url != current_user.get("avatar_url"):
        assignments.append("avatar_url = %s")
        params.append(payload.avatar_url)

    if not assignments:
        return UserEnvelope(user=UserOut.model_validate(current_user))

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if rename:
                    if display_name_taken(cur, payload.username, current_user["id"]):
                        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_USERNAME_TAKEN)

                cur.execute(
                    f"""
                    UPDATE public.users
                    SET {", ".join(assignments)}, updated_at = NOW()
                    WHERE id = %s
                    RETURNING *
                    """,
                    (*params, current_user["id"]),
                )
                updated = attach_roles_one(cur, cur.fetchone())
    except pg_errors.UniqueViolation as exc:
        # Lost a race with another rename between the check and the UPDATE.
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=_USERNAME_TAKEN) from exc
    except pg_errors.UndefinedColumn as exc:
        detail = MIGRATION_004_MISSING if "avatar_url" in str(exc) else _MIGRATION_003_MISSING
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=detail) from exc

    if not updated:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authenticated user no longer exists.",
        )
    return UserEnvelope(user=UserOut.model_validate(updated))


@router.post("/change-password", response_model=ChangePasswordResponse)
def change_password(
    payload: ChangePasswordRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ChangePasswordResponse:
    """Change the caller's password and sign out every existing session of the
    account (other devices, and anyone holding a stolen token). The response
    carries a fresh `token` for the device that made the change."""
    stored_hash = current_user.get("password_hash") or ""
    if not account_has_password(stored_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This account signs in with Google or KYUUCON and has no password to change.",
        )
    if not verify_password(payload.current_password, stored_hash):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Current password is incorrect.",
        )
    try:
        validate_new_password(payload.current_password, payload.new_password)
    except ValueError as exc:
        # Plain 422: the named constant differs between Starlette versions.
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    now = datetime.now(timezone.utc)
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.users
                SET password_hash = %s, updated_at = NOW()
                WHERE id = %s
                """,
                (hash_password(payload.new_password), current_user["id"]),
            )
        sessions_ended = end_other_sessions(conn, current_user["id"], now=now)
    # Issued at `now`, which is not before the cut-off just stored.
    return ChangePasswordResponse(
        ok=True,
        token=create_access_token(current_user, now=now),
        other_sessions_signed_out=sessions_ended,
    )


@router.post("/logout", response_model=OkResponse)
def logout(
    credentials: HTTPAuthorizationCredentials | None = Depends(_optional_bearer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> OkResponse:
    if credentials and credentials.credentials:
        revoke_token(conn, credentials.credentials)
    return OkResponse(ok=True)


@router.patch("/view-mode", response_model=UserEnvelope)
def switch_view_mode(
    payload: SwitchViewModeRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> UserEnvelope:
    if payload.active_view_mode == "merchant" and not is_merchant(current_user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Unlock a Tenant booth first.",
        )

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.users
                SET active_view_mode = %s, updated_at = NOW()
                WHERE id = %s
                RETURNING *
                """,
                (payload.active_view_mode, current_user["id"]),
            )
            updated = attach_roles_one(cur, cur.fetchone())

    return UserEnvelope(user=UserOut.model_validate(updated))


# ============================================================================
# PHASE 15: "CONTINUE WITH KYUUCON" SSO (OAuth 2.0 + OIDC, Code + PKCE S256)
# ============================================================================

KYUUCON_COMPLETE_PATH = "/auth/kyuucon/complete"
_NO_STORE = {"Cache-Control": "no-store", "Pragma": "no-cache", "Referrer-Policy": "no-referrer"}


def _spa_redirect(fragment: dict[str, str]) -> RedirectResponse:
    """Back to the SPA. Tickets ride in the #fragment: never sent to a server,
    never in access logs or Referer headers."""
    url = f"{settings.kyuucon_sso.frontend_url}{KYUUCON_COMPLETE_PATH}#{urlencode(fragment)}"
    return RedirectResponse(url, status_code=status.HTTP_303_SEE_OTHER, headers=_NO_STORE)


def _require_sso_enabled() -> None:
    if not settings.kyuucon_sso.enabled:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=sso_service.SSO_DISABLED_MESSAGE)


def _sso_http_error(exc: SsoError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=str(exc))


@router.get("/kyuucon/config", response_model=KyuuconSsoConfigResponse)
def kyuucon_config() -> KyuuconSsoConfigResponse:
    sso = settings.kyuucon_sso
    return KyuuconSsoConfigResponse(enabled=sso.enabled, mode="mock" if sso.mode == "mock" else "live")


@router.get("/kyuucon/start")
def kyuucon_start(
    redirect: str | None = Query(default=None, max_length=512),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> RedirectResponse:
    """Begin a KYUUCON sign-in: store a single-use state + PKCE verifier
    (5 minutes) and send the browser to KYUUCON's authorize screen."""
    sso = settings.kyuucon_sso
    if not sso.enabled:
        return _spa_redirect({"error": sso_service.SSO_DISABLED_MESSAGE})
    try:
        login = sso_service.create_login_state(conn, redirect)
    except SsoError as exc:
        return _spa_redirect({"error": str(exc)})
    return RedirectResponse(
        sso_service.build_authorize_url(sso, login), status_code=status.HTTP_302_FOUND, headers=_NO_STORE
    )


@router.get("/kyuucon/callback")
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
        return _spa_redirect({"error": sso_service.SSO_DISABLED_MESSAGE})
    try:
        # Always consume the state first, so it can never be replayed.
        login = sso_service.consume_login_state(conn, state)
        if error:
            raise SsoError("KYUUCON sign-in was cancelled." if error == "access_denied" else sso_service.SSO_FAILED_MESSAGE)
        if not code:
            raise SsoError(sso_service.SSO_FAILED_MESSAGE)
        identity = sso_service.exchange_code(sso, code=code, login=login)
        resolution = sso_service.resolve_account(conn, identity)
    except SsoError as exc:
        return _spa_redirect({"error": str(exc)})

    if resolution.kind == "session" and resolution.user is not None:
        fragment = {"login_ticket": sso_service.issue_login_ticket(resolution.user["id"]), "next": login.redirect_to}
        if resolution.linked_existing:
            fragment["linked"] = "1"
        return _spa_redirect(fragment)
    return _spa_redirect({"onboarding_token": resolution.onboarding_token or "", "next": login.redirect_to})


@router.post("/kyuucon/session", response_model=AuthResponse)
def kyuucon_session(
    payload: KyuuconSessionRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    """Redeem the single-use, 2-minute login ticket from the callback for a
    normal RallyPOS session token (KYUUCON's own access token is not used)."""
    _require_sso_enabled()
    try:
        claims = sso_service.decode_login_ticket(payload.login_ticket)
    except SsoError as exc:
        raise _sso_http_error(exc) from exc
    with conn.transaction():
        if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=sso_service.TICKET_INVALID_MESSAGE)
        with conn.cursor() as cur:
            try:
                cur.execute("SELECT * FROM public.users WHERE id = %s", (str(claims["sub"]),))
            except pg_errors.DataError as exc:
                raise HTTPException(status_code=401, detail=sso_service.TICKET_INVALID_MESSAGE) from exc
            user = attach_roles_one(cur, cur.fetchone())
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=sso_service.TICKET_INVALID_MESSAGE)
    return AuthResponse(token=create_access_token(user), user=UserOut.model_validate(user))


@router.post("/kyuucon/complete", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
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
    except SsoError as exc:
        raise _sso_http_error(exc) from exc
    sub = str(claims["sub"])
    display_name = payload.display_name

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT * FROM public.users WHERE kyuucon_sub = %s LIMIT 1", (sub,))
                existing = cur.fetchone()
                if existing:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="This KYUUCON account already has a RallyPOS account. Continue with KYUUCON to sign in.",
                    )
                if display_name_taken(cur, display_name):
                    raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=DISPLAY_NAME_TAKEN)
                # Spent only if the account is really created (same transaction).
                if not sso_service.claim_single_use(conn, str(claims["jti"]), int(claims["exp"])):
                    raise HTTPException(
                        status_code=status.HTTP_401_UNAUTHORIZED, detail=sso_service.ONBOARDING_INVALID_MESSAGE
                    )
                email = sso_service.email_for_new_account(cur, claims)
                new_id = str(uuid.uuid4())
                now = datetime.now(timezone.utc)
                cur.execute(
                    """
                    INSERT INTO public.users (
                        id, email, username, password_hash, kyuucon_sub, active_view_mode,
                        lifetime_actual_spent_idr, lifetime_sales_idr,
                        events_count, earned_badges, created_at, updated_at
                    )
                    VALUES (%s, %s, %s, %s, %s, 'buyer', 0, 0, 0, '{}'::TEXT[], %s, %s)
                    RETURNING *
                    """,
                    (new_id, email, display_name, sso_service.KYUUCON_PASSWORD_SENTINEL, sub, now, now),
                )
                created = cur.fetchone()
                grant_role(cur, user_id=new_id, role=BUYER)
                user = attach_roles_one(cur, created)
    except pg_errors.UniqueViolation as exc:
        text = str(exc)
        if "display_name" in text or "username" in text:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=DISPLAY_NAME_TAKEN) from exc
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This KYUUCON account already has a RallyPOS account. Continue with KYUUCON to sign in.",
        ) from exc
    except pg_errors.UndefinedColumn as exc:
        raise HTTPException(status_code=503, detail=sso_service.MIGRATION_013_MISSING) from exc

    return AuthResponse(token=create_access_token(user), user=UserOut.model_validate(user))


# ----------------------------------------------------------------------------
# Mock KYUUCON authorize screen (APP_ENV=development + KYUUCON_SSO_MODE=mock)
# ----------------------------------------------------------------------------
_MOCK_PARAMS = ("client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "nonce", "scope")


def _require_mock() -> None:
    sso = settings.kyuucon_sso
    if not (sso.enabled and sso.mock_allowed):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found.")


def _check_mock_request(params: dict[str, str]) -> None:
    sso = settings.kyuucon_sso
    challenge = params.get("code_challenge", "")
    if (
        params.get("client_id") != sso.client_id
        or params.get("redirect_uri") != sso.redirect_uri
        or params.get("code_challenge_method") != "S256"
        or not (43 <= len(challenge) <= 128)
        or not params.get("state")
        or not params.get("nonce")
    ):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="invalid_request")


_MOCK_PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>KYUUCON Account &middot; Mock Sign-In</title>
<style>
  :root {{ color-scheme: light dark; }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #0b1020; color: #f2f4fb; }}
  .card {{ width: 100%; max-width: 440px; background: #141a2e; border: 1px solid #2b3557;
    border-radius: 18px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }}
  .brand {{ display: flex; align-items: center; gap: 10px; font-weight: 800; letter-spacing: .08em; }}
  .mark {{ width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center;
    background: #ff3d7f; color: #fff; font-weight: 900; }}
  .tag {{ margin-left: auto; font-size: 11px; font-weight: 700; letter-spacing: .04em;
    border: 1px solid #f5b83d; color: #ffd27a; border-radius: 999px; padding: 2px 8px; }}
  h1 {{ font-size: 18px; margin: 18px 0 4px; }}
  p.sub {{ margin: 0 0 16px; color: #c3c9de; font-size: 13px; }}
  form.acct button {{ width: 100%; text-align: left; display: block; cursor: pointer; margin: 0 0 10px;
    background: #1c2440; color: #f2f4fb; border: 1px solid #34406a; border-radius: 12px;
    padding: 12px 14px; font: inherit; }}
  form.acct button:hover, form.acct button:focus-visible {{ border-color: #ff6b9d; outline: none; }}
  .n {{ font-weight: 700; }} .e {{ font-size: 12px; color: #c3c9de; }}
  .h {{ font-size: 11px; color: #9fb0e0; margin-top: 2px; }}
  .v {{ font-size: 10px; font-weight: 700; border-radius: 999px; padding: 1px 6px; margin-left: 6px; }}
  .ok {{ background: #123d2a; color: #7ee2aa; }} .no {{ background: #44201f; color: #ffb4a8; }}
  fieldset {{ border: 1px solid #2b3557; border-radius: 12px; padding: 12px; margin: 6px 0 12px; }}
  legend {{ font-size: 12px; font-weight: 700; color: #c3c9de; padding: 0 4px; }}
  label {{ display: block; font-size: 12px; color: #c3c9de; margin: 6px 0 4px; }}
  input[type=text], input[type=email] {{ width: 100%; padding: 9px 11px; border-radius: 10px;
    border: 1px solid #34406a; background: #0f1427; color: #f2f4fb; font: inherit; }}
  .row {{ display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 13px; }}
  .primary {{ margin-top: 12px; width: 100%; padding: 10px; border: 0; border-radius: 10px;
    background: #ff3d7f; color: #fff; font-weight: 800; cursor: pointer; font: inherit; }}
  .cancel {{ display: block; text-align: center; margin-top: 8px; color: #c3c9de; font-size: 13px; }}
  .fine {{ font-size: 11px; color: #9fb0e0; margin-top: 14px; }}
</style></head>
<body><main class="card">
  <div class="brand"><span class="mark" aria-hidden="true">K</span>KYUUCON
    <span class="tag">MOCK &middot; DEV ONLY</span></div>
  <h1>Sign in to RallyPOS</h1>
  <p class="sub">RallyPOS is asking for your KYUUCON profile and email
    (<code>{scope}</code>). Choose a mock KYUUCON account:</p>
  {accounts}
  <form method="post" action="{action}" class="custom">
    {hidden}
    <fieldset><legend>Or a custom mock KYUUCON account</legend>
      <label for="mk-name">Name</label>
      <input id="mk-name" name="name" type="text" maxlength="80" placeholder="e.g. Hikari Sato">
      <label for="mk-email">Email</label>
      <input id="mk-email" name="email" type="email" maxlength="254" placeholder="hikari@kyuucon.example">
      <div class="row"><input id="mk-verified" name="email_verified" type="checkbox" value="1" checked>
        <label for="mk-verified" style="margin:0">Email verified by KYUUCON</label></div>
      <button class="primary" type="submit" name="account" value="custom">Continue as custom account</button>
    </fieldset>
  </form>
  <form method="post" action="{action}">{hidden}
    <button class="cancel" type="submit" name="account" value="__deny__"
      style="background:none;border:0;cursor:pointer;width:100%;font:inherit;color:#c3c9de">Cancel</button>
  </form>
  <p class="fine">Local mock of the KYUUCON 2026 SSO screen. The authorization code it returns is
    exchanged server-side with PKCE S256 exactly like the live flow.</p>
</main></body></html>"""


@router.get("/kyuucon/mock/authorize", response_class=HTMLResponse, include_in_schema=False)
def kyuucon_mock_authorize(request: Request) -> HTMLResponse:
    _require_mock()
    params = {k: request.query_params.get(k, "") for k in _MOCK_PARAMS}
    if request.query_params.get("response_type") != "code":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="unsupported_response_type")
    _check_mock_request(params)
    action = "/api/auth/kyuucon/mock/authorize"
    hidden = "".join(
        f'<input type="hidden" name="{k}" value="{html.escape(v, quote=True)}">' for k, v in params.items()
    )
    accounts = "".join(
        f'<form method="post" action="{action}" class="acct">{hidden}'
        f'<button type="submit" name="account" value="{html.escape(a.sub, quote=True)}">'
        f'<span class="n">{html.escape(a.name)}</span>'
        f'<span class="v {"ok" if a.email_verified else "no"}">{"verified" if a.email_verified else "unverified"}</span>'
        f'<div class="e">{html.escape(a.email)}</div><div class="h">{html.escape(a.hint)}</div>'
        "</button></form>"
        for a in sso_service.MOCK_ACCOUNTS
    )
    page = _MOCK_PAGE.format(scope=html.escape(params["scope"]), accounts=accounts, hidden=hidden, action=action)
    # form-action covers the whole redirect chain (callback -> SPA), so the
    # SPA origin must be allowed too.
    csp = (
        "default-src 'none'; style-src 'unsafe-inline'; "
        f"form-action 'self' {settings.kyuucon_sso.frontend_url}; frame-ancestors 'none'"
    )
    return HTMLResponse(page, headers={**_NO_STORE, "X-Frame-Options": "DENY", "Content-Security-Policy": csp})


@router.post("/kyuucon/mock/authorize", include_in_schema=False)
async def kyuucon_mock_approve(request: Request) -> RedirectResponse:
    """The mock screen's choice: issue a one-time code bound to the PKCE
    challenge and send the browser back to the callback (like KYUUCON would)."""
    _require_mock()
    body = (await request.body())[:8192].decode("utf-8", errors="replace")
    form = {k: v[0] for k, v in parse_qs(body).items()}
    params = {k: form.get(k, "") for k in _MOCK_PARAMS}
    _check_mock_request(params)
    redirect_uri = params["redirect_uri"]
    choice = form.get("account", "")
    if choice == "__deny__":
        query = urlencode({"error": "access_denied", "state": params["state"]})
        return RedirectResponse(f"{redirect_uri}?{query}", status_code=status.HTTP_303_SEE_OTHER, headers=_NO_STORE)
    if choice == "custom":
        try:
            account = sso_service.mock_account_from_form(
                form.get("name", ""), form.get("email", ""), form.get("email_verified") == "1"
            )
        except SsoError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    else:
        account = next((a for a in sso_service.MOCK_ACCOUNTS if a.sub == choice), None)
        if account is None:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unknown mock account.")
    code = sso_service.mock_provider.issue_code(
        client_id=params["client_id"],
        redirect_uri=redirect_uri,
        code_challenge=params["code_challenge"],
        nonce=params["nonce"],
        account=account,
    )
    query = urlencode({"code": code, "state": params["state"]})
    return RedirectResponse(f"{redirect_uri}?{query}", status_code=status.HTTP_303_SEE_OTHER, headers=_NO_STORE)
