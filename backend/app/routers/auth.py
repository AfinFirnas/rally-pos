from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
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
            detail="This account signs in with Google and has no password to change.",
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
