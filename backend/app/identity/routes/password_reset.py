"""Forgot password (Phase 23): a code by email, then a new password.

    POST /forgot-password   email a code; the answer is the same for everybody
    POST /reset-password    the right code sets the password and ends every session

Neither route tells whether an email has an account. The request is counted
before the account is looked up, the lookup and the email happen after the
answer has left, and every refused code gets the same text.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, status
from psycopg import Connection, Cursor
from starlette.concurrency import run_in_threadpool

from ... import limits, rate_limit
from ...api_error import ApiError
from ...database import DbScope, get_db, get_db_scope
from ...schemas import (
    ForgotPasswordRequest,
    ForgotPasswordResponse,
    ResetPasswordRequest,
    ResetPasswordResponse,
)
from .. import email_otp, users_repo
from ..email_otp import OTP_MAX_ATTEMPTS, RESEND_COOLDOWN_SECONDS, RESET_PASSWORD, VERIFY_EMAIL, Outcome
from ..passwords import hash_password, is_locked_demo_account
from ..tokens import end_other_sessions
from .verification import (
    OTP_EXPIRES_IN_SECONDS,
    OutgoingCode,
    new_code,
    require_email_service,
    send,
    take_send_slot,
)

router = APIRouter()

CODE_SENT_MESSAGE = "If an account exists for that email, we sent a 6-digit reset code."
CODE_REFUSED_MESSAGE = (
    "That code is wrong or has expired. "
    f"After {OTP_MAX_ATTEMPTS} wrong tries a code stops working and you need a new one."
)
PASSWORD_CHANGED_MESSAGE = "Your password has been changed. Sign in with the new one."


def _require_migration_020(cur: Cursor[dict[str, Any]]) -> None:
    if not email_otp.reset_codes_allowed(cur):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=email_otp.MIGRATION_020_MISSING
        )


def _find_account(cur: Cursor[dict[str, Any]], email: str) -> dict[str, Any] | None:
    user = users_repo.find_by_email(cur, email)
    return None if user is None or is_locked_demo_account(user.get("password_hash")) else user


@router.post("/forgot-password", response_model=ForgotPasswordResponse)
async def forgot_password(
    payload: ForgotPasswordRequest,
    request: Request,
    background: BackgroundTasks,
    db: DbScope = Depends(get_db_scope),
) -> ForgotPasswordResponse:
    require_email_service()
    await run_in_threadpool(_count_request, db, payload.email, rate_limit.client_ip(request))
    background.add_task(_email_code, db, payload.email)
    return ForgotPasswordResponse(
        message=CODE_SENT_MESSAGE,
        expires_in_seconds=OTP_EXPIRES_IN_SECONDS,
        resend_available_in_seconds=RESEND_COOLDOWN_SECONDS,
    )


def _count_request(db: DbScope, email: str, address: str) -> None:
    with db() as conn:
        with conn.transaction(), conn.cursor() as cur:
            _require_migration_020(cur)
        take_send_slot(conn, email, address)


async def _email_code(db: DbScope, email: str) -> None:
    outgoing = await run_in_threadpool(_new_reset_code, db, email)
    if outgoing is not None:
        await send(db, outgoing)  # a failure is in the server log


def _new_reset_code(db: DbScope, email: str) -> OutgoingCode | None:
    with db() as conn, conn.transaction(), conn.cursor() as cur:
        user = _find_account(cur, email)
        return new_code(cur, user, RESET_PASSWORD) if user else None


@router.post("/reset-password", response_model=ResetPasswordResponse)
def reset_password(
    payload: ResetPasswordRequest,
    request: Request,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ResetPasswordResponse:
    """Whoever entered the code reads that inbox, so the account counts as
    verified too: an address that was never confirmed is now."""
    address = rate_limit.client_ip(request)
    with rate_limit.count_failures(
        conn,
        limits.OTP_VERIFY_ADDRESS.key(address),
        is_failure=lambda exc: exc.status_code == status.HTTP_400_BAD_REQUEST,
    ):
        with conn.transaction(), conn.cursor() as cur:
            _require_migration_020(cur)
            changed = _change_password(conn, cur, payload)
        conn.commit()  # a wrong guess stays counted
        if not changed:
            raise ApiError(status.HTTP_400_BAD_REQUEST, "OTP_INVALID", CODE_REFUSED_MESSAGE)
    # The failed sign-ins that led here must not keep the new password out.
    rate_limit.clear(
        conn, limits.LOGIN_ACCOUNT_FROM_ADDRESS.key(payload.email, address), limits.LOGIN_ACCOUNT.key(payload.email)
    )
    return ResetPasswordResponse(message=PASSWORD_CHANGED_MESSAGE)


def _change_password(
    conn: Connection[dict[str, Any]], cur: Cursor[dict[str, Any]], payload: ResetPasswordRequest
) -> bool:
    user = _find_account(cur, payload.email)
    if user is None:
        return False
    if email_otp.redeem_code(cur, user["id"], payload.code, RESET_PASSWORD).outcome is not Outcome.VERIFIED:
        return False
    users_repo.set_password_hash(cur, user["id"], hash_password(payload.new_password))
    email_otp.cancel_codes(cur, user["id"], VERIFY_EMAIL)  # nothing left to verify
    end_other_sessions(conn, user["id"], now=datetime.now(timezone.utc))
    return True
