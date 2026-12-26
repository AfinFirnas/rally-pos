"""The signed-in user's account: display name, privacy, photo, password, view mode."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from psycopg import Connection, errors as pg_errors

from ... import limits, rate_limit
from ...database import get_db
from ...media import MIGRATION_004_MISSING
from ...schemas import (
    ChangePasswordRequest,
    ChangePasswordResponse,
    DisplayNameAvailabilityResponse,
    SwitchViewModeRequest,
    UpdateProfileRequest,
    UserEnvelope,
)
from ...sales.void_pin import SlidingWindowLimiter
from .. import users_repo
from ..dependencies import get_current_user
from ..display_names import DISPLAY_NAME_TAKEN, display_name_format_error
from ..passwords import account_has_password, hash_password, validate_new_password, verify_password
from ..roles import is_merchant
from ..tokens import create_access_token, end_other_sessions
from .common import conflict, user_envelope

router = APIRouter()

MIGRATION_003_MISSING = (
    "Leaderboard privacy is not available yet: apply sql/migrations/003_phase5_account_privacy.sql."
)

# Phase 14: the live "already taken" check is public, so cap it per client
# (a debounced form sends a few requests a second at most).
DISPLAY_NAME_CHECK_MAX_REQUESTS = 40
DISPLAY_NAME_CHECK_WINDOW_SECONDS = 60.0
display_name_check_limiter = SlidingWindowLimiter(
    max_failures=DISPLAY_NAME_CHECK_MAX_REQUESTS,
    window_seconds=DISPLAY_NAME_CHECK_WINDOW_SECONDS,
)


@router.get("/display-name-available", response_model=DisplayNameAvailabilityResponse)
def display_name_available(
    request: Request,
    name: str = Query(default="", max_length=200),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> DisplayNameAvailabilityResponse:
    """Live sign-up check. Returns only {available, reason}: never an email or id."""
    _throttle_display_name_checks(request)

    format_error = display_name_format_error(name)
    if format_error is not None:
        return DisplayNameAvailabilityResponse(available=False, reason=format_error)
    with conn.cursor() as cur:
        if users_repo.display_name_taken(cur, name):
            return DisplayNameAvailabilityResponse(available=False, reason=DISPLAY_NAME_TAKEN)
    return DisplayNameAvailabilityResponse(available=True, reason=None)


def _throttle_display_name_checks(request: Request) -> None:
    client_key = request.client.host if request.client else "unknown"
    retry_after = display_name_check_limiter.retry_after(client_key)
    if retry_after is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many display name checks. Please slow down.",
            headers={"Retry-After": str(retry_after)},
        )
    # Every check counts, not only failures: this is a request budget.
    display_name_check_limiter.record_failure(client_key)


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
    changes = _profile_changes(payload, current_user)
    if not changes:
        return user_envelope(current_user)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if "username" in changes and users_repo.display_name_taken(
                    cur, changes["username"], current_user["id"]
                ):
                    raise conflict(DISPLAY_NAME_TAKEN)
                if "username" in changes:
                    users_repo.free_abandoned_display_name(cur, changes["username"])
                updated = users_repo.update_user(cur, current_user["id"], changes)
    except pg_errors.UniqueViolation as exc:
        # Lost a race with another rename between the check and the UPDATE.
        raise conflict(DISPLAY_NAME_TAKEN) from exc
    except pg_errors.UndefinedColumn as exc:
        detail = MIGRATION_004_MISSING if "avatar_url" in str(exc) else MIGRATION_003_MISSING
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=detail) from exc

    if not updated:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authenticated user no longer exists.",
        )
    return user_envelope(updated)


def _profile_changes(payload: UpdateProfileRequest, current_user: dict[str, Any]) -> dict[str, Any]:
    """Only the columns that really change, in a stable order."""
    changes: dict[str, Any] = {}
    if payload.username is not None and payload.username != current_user["username"]:
        changes["username"] = payload.username
    if payload.anonymous_leaderboard is not None:
        changes["anonymous_leaderboard"] = payload.anonymous_leaderboard
    if payload.avatar_sent and payload.avatar_url != current_user.get("avatar_url"):
        changes["avatar_url"] = payload.avatar_url
    return changes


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
    attempts = limits.CHANGE_PASSWORD.key(current_user["id"])
    rate_limit.take(conn, attempts)
    if not verify_password(payload.current_password, stored_hash):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Current password is incorrect.")
    rate_limit.clear(conn, attempts)
    try:
        validate_new_password(payload.current_password, payload.new_password)
    except ValueError as exc:
        # Plain 422: the named constant differs between Starlette versions.
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    now = datetime.now(timezone.utc)
    with conn.transaction():
        with conn.cursor() as cur:
            users_repo.set_password_hash(cur, current_user["id"], hash_password(payload.new_password))
        sessions_ended = end_other_sessions(conn, current_user["id"], now=now)
    # Issued at `now`, which is not before the cut-off just stored.
    return ChangePasswordResponse(
        ok=True,
        token=create_access_token(current_user, now=now),
        other_sessions_signed_out=sessions_ended,
    )


@router.patch("/view-mode", response_model=UserEnvelope)
def switch_view_mode(
    payload: SwitchViewModeRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> UserEnvelope:
    if payload.active_view_mode == "merchant" and not is_merchant(current_user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Unlock a Tenant booth first.")

    with conn.transaction():
        with conn.cursor() as cur:
            updated = users_repo.update_user(
                cur, current_user["id"], {"active_view_mode": payload.active_view_mode}
            )
    return user_envelope(updated)
