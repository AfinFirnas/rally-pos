"""Cashier Mode (Phase 25): lock this device to one booth, and unlock it.

    POST /api/auth/cashier-lock     {event_id, pin}
    POST /api/auth/cashier-unlock   {pin} or {password}

Both swap the device's session: the old token stops working at once.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, status
from fastapi.security import HTTPAuthorizationCredentials
from psycopg import Connection, errors as pg_errors

from ... import limits, rate_limit
from ...api_error import ApiError
from ...database import get_db
from ...sales.booths_repo import fetch_user_booth
from ...schemas import AuthResponse, CashierLockRequest, CashierLockResponse, CashierUnlockRequest, UserOut
from .. import cashier, users_repo
from ..dependencies import bearer_scheme, get_current_user, get_user_or_cashier
from ..passwords import account_has_password, verify_password
from ..tokens import (
    CASHIER_SESSION_ENDED_MESSAGE,
    create_cashier_token,
    revoke_token,
    session_expiry,
    unauthorized,
)
from .common import cashier_out, session_response

router = APIRouter()

Row = dict[str, Any]

BOOTH_REQUIRED_MESSAGE = "Only a Tenant with a booth at this event can lock Cashier Mode."
NOT_LOCKED_MESSAGE = "This device is not in Cashier Mode."
NO_PASSWORD_MESSAGE = (
    "This account has no password yet. Use the PIN, or set a password with "
    '"Forgot password?" on another device and sign in again here.'
)
WRONG_PASSWORD_MESSAGE = "Incorrect password."


class WrongPin(ApiError):
    """A PIN that was compared and did not match: it counts toward the limits."""


@router.post("/cashier-lock", response_model=CashierLockResponse)
def lock_cashier_mode(
    payload: CashierLockRequest,
    credentials: HTTPAuthorizationCredentials = Depends(bearer_scheme),
    current_user: Row = Depends(get_current_user),
    conn: Connection[Row] = Depends(get_db),
) -> CashierLockResponse:
    """Hand this device to a booth helper. The answer carries the session to
    use from now on; the full one the request came with is signed out."""
    now = datetime.now(timezone.utc)
    try:
        with conn.transaction(), conn.cursor() as cur:
            booth = fetch_user_booth(cur, event_id=str(payload.event_id), user_id=str(current_user["id"]))
            if booth is None:
                raise ApiError(status.HTTP_403_FORBIDDEN, "CASHIER_BOOTH_REQUIRED", BOOTH_REQUIRED_MESSAGE)
            lock_id = cashier.create_lock(
                cur, user_id=current_user["id"], booth=booth, pin=payload.pin, expires_at=session_expiry(now)
            )
    except pg_errors.UndefinedTable as exc:
        raise cashier.migration_021_missing() from exc

    place = {"lock_id": lock_id, "event_id": booth["event_id"], "brand_id": booth["tenant_id"]}
    scope = cashier.find_scope(conn, cashier.session_claims(**place), current_user["id"])
    if scope is None:  # the booth was removed this very moment
        raise ApiError(status.HTTP_403_FORBIDDEN, "CASHIER_BOOTH_REQUIRED", BOOTH_REQUIRED_MESSAGE)
    revoke_token(conn, credentials.credentials)
    # Before answering: the device must never hold a token without its lock.
    conn.commit()
    return CashierLockResponse(
        token=create_cashier_token(current_user["id"], **place, now=now),
        user=UserOut.model_validate(cashier.as_cashier(current_user, scope)),
        cashier=cashier_out(scope),
    )


@router.post("/cashier-unlock", response_model=AuthResponse)
def unlock_cashier_mode(
    payload: CashierUnlockRequest,
    current_user: Row = Depends(get_user_or_cashier),
    conn: Connection[Row] = Depends(get_db),
) -> AuthResponse:
    """Give the device its full session back, for the PIN or the account password."""
    scope = cashier.cashier_scope(current_user)
    if scope is None:
        raise ApiError(status.HTTP_409_CONFLICT, "CASHIER_NOT_LOCKED", NOT_LOCKED_MESSAGE)
    if payload.pin is not None:
        _unlock_with_pin(conn, scope.lock_id, payload.pin)
    else:
        _unlock_with_password(conn, scope.lock_id, current_user, payload.password or "")
    user = users_repo.find_by_id(conn, str(current_user["id"]))
    if user is None:
        raise unauthorized("Authenticated user no longer exists.")
    return session_response(user)


def _unlock_with_pin(conn: Connection[Row], lock_id: str, pin: str) -> None:
    with rate_limit.count_failures(
        conn,
        limits.CASHIER_PIN_HOURLY.key(lock_id),
        is_failure=lambda exc: isinstance(exc, WrongPin),
        message=_hourly_limit_message,
    ):
        # Committed before anything is raised: a wrong PIN has to stay counted.
        with conn.transaction(), conn.cursor() as cur:
            guess = cashier.try_pin(cur, lock_id, pin)
        if guess is None:
            raise unauthorized(CASHIER_SESSION_ENDED_MESSAGE)
        if guess.unlocked:
            return
        if guess.retry_after:
            raise (WrongPin if guess.wrong else ApiError)(
                status.HTTP_429_TOO_MANY_REQUESTS,
                "CASHIER_PIN_COOLDOWN",
                f"Too many wrong PINs. Try again in {rate_limit.wait_text(guess.retry_after)}, "
                "or unlock with the account password.",
                headers={"Retry-After": str(guess.retry_after)},
                retry_after_seconds=guess.retry_after,
            )
        tries = "1 try" if guess.attempts_left == 1 else f"{guess.attempts_left} tries"
        raise WrongPin(
            status.HTTP_403_FORBIDDEN,
            "CASHIER_PIN_INVALID",
            f"Wrong PIN. {tries} left.",
            attempts_left=guess.attempts_left,
        )


def _hourly_limit_message(retry_after: int) -> str:
    return (
        f"Too many wrong PINs. Unlock with the account password, or try again in {rate_limit.wait_text(retry_after)}."
    )


def _unlock_with_password(conn: Connection[Row], lock_id: str, current_user: Row, password: str) -> None:
    stored_hash = str(current_user.get("password_hash") or "")
    if not account_has_password(stored_hash):
        raise ApiError(status.HTTP_400_BAD_REQUEST, "CASHIER_NO_PASSWORD", NO_PASSWORD_MESSAGE)
    attempts = limits.CASHIER_PASSWORD.key(current_user["id"])
    rate_limit.take(conn, attempts)
    if not verify_password(password, stored_hash):
        raise ApiError(status.HTTP_403_FORBIDDEN, "CASHIER_PASSWORD_INVALID", WRONG_PASSWORD_MESSAGE)
    rate_limit.clear(conn, attempts)
    with conn.transaction(), conn.cursor() as cur:
        if not cashier.delete_lock(cur, lock_id):
            raise unauthorized(CASHIER_SESSION_ENDED_MESSAGE)
