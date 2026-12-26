"""Email verification: enter the code, ask for another one (Phase 21).

    POST /verify-email-otp   the right code verifies the account and signs it in
    POST /resend-email-otp   a fresh code, optionally to a corrected address

Sign-up, sign-in and KYUUCON use the helpers here to send a code too. An email
server can take seconds, so nothing here keeps a database connection while it
waits for one.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from psycopg import Connection, errors as pg_errors
from starlette.concurrency import run_in_threadpool

from ... import limits, rate_limit
from ...api_error import ApiError
from ...database import DbScope, get_db, get_db_scope
from ...rate_limit import LimitKey
from ...schemas import (
    AuthResponse,
    ResendEmailOtpRequest,
    ResendEmailOtpResponse,
    VerificationRequiredResponse,
    VerifyEmailOtpRequest,
)
from ...services import email_service
from ...services.email_service import EmailDeliveryError
from .. import email_otp, users_repo
from ..email_otp import OTP_MAX_ATTEMPTS, OTP_TTL, RESEND_COOLDOWN_SECONDS, Outcome
from .common import EMAIL_TAKEN, session_response

router = APIRouter()

EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED"
OTP_EXPIRES_IN_SECONDS = int(OTP_TTL.total_seconds())

EMAIL_UNAVAILABLE_MESSAGE = "RallyPOS cannot send emails right now. Please try again later."
SEND_FAILED_MESSAGE = "We could not send the email. Please try again in a moment."
OTP_INVALID_MESSAGE = "That code is not right."
OTP_EXPIRED_MESSAGE = "This code has expired. Send a new one."
OTP_LOCKED_MESSAGE = f"Too many wrong codes ({OTP_MAX_ATTEMPTS}). Send a new one."
SIGN_UP_ENDED_MESSAGE = "This sign-up is no longer valid. Please register again."


# ----------------------------------------------------------------------------
# Sending
# ----------------------------------------------------------------------------
@dataclass(frozen=True)
class OutgoingCode:
    user_id: str
    email: str
    otp: str = field(repr=False)
    purpose: str = email_otp.VERIFY_EMAIL


def require_email_service() -> None:
    if not email_service.can_send():
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, "EMAIL_UNAVAILABLE", EMAIL_UNAVAILABLE_MESSAGE)


def migration_019_missing() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=email_otp.MIGRATION_019_MISSING
    )


def take_send_slot(conn: Connection[dict[str, Any]], email: str, address: str) -> None:
    """Count one email to `email`: 429 inside the 60-second pause or over a
    limit. Commits, so call it outside a transaction block."""
    _take(
        conn,
        "OTP_COOLDOWN",
        lambda seconds: f"Please wait {rate_limit.wait_text(seconds)} before asking for another code.",
        limits.OTP_COOLDOWN.key(email),
    )
    _take(
        conn,
        "OTP_RATE_LIMITED",
        lambda seconds: f"Too many codes were sent. Please try again in {rate_limit.wait_text(seconds)}.",
        limits.OTP_SEND_EMAIL.key(email),
        limits.OTP_SEND_EMAIL_DAILY.key(email),
        limits.OTP_SEND_ADDRESS.key(address),
    )


def _take(conn: Connection[dict[str, Any]], code: str, message: Any, *keys: LimitKey) -> None:
    try:
        rate_limit.take(conn, *keys, message=message)
    except HTTPException as exc:
        headers = dict(exc.headers or {})
        raise ApiError(
            exc.status_code, code, str(exc.detail), headers=headers,
            retry_after_seconds=int(headers.get("Retry-After", RESEND_COOLDOWN_SECONDS)),
        ) from exc


def new_code(cur: Any, user: dict[str, Any], purpose: str = email_otp.VERIFY_EMAIL) -> OutgoingCode:
    otp = email_otp.issue_code(cur, user, purpose)
    return OutgoingCode(str(user["id"]), str(user["email"]).lower(), otp, purpose)


async def send(db: DbScope, outgoing: OutgoingCode) -> bool:
    """False when the email did not leave: the code is cancelled."""
    deliver = (
        email_service.send_password_reset_code
        if outgoing.purpose == email_otp.RESET_PASSWORD
        else email_service.send_verification_code
    )
    try:
        await deliver(
            to=outgoing.email, code=outgoing.otp, expires_in_minutes=OTP_EXPIRES_IN_SECONDS // 60
        )
    except EmailDeliveryError:
        await run_in_threadpool(_not_sent, db, outgoing)
        return False
    return True


def _not_sent(db: DbScope, outgoing: OutgoingCode) -> None:
    with db() as conn:
        with conn.transaction(), conn.cursor() as cur:
            email_otp.cancel_codes(cur, outgoing.user_id, outgoing.purpose)
        # A reset code waits its minute all the same: skipping it would only
        # ever happen to an email that has an account.
        if outgoing.purpose == email_otp.VERIFY_EMAIL:
            rate_limit.clear(conn, limits.OTP_COOLDOWN.key(outgoing.email))


def verification_required(
    user_id: Any, email: str, *, code_sent: bool, resend_in: int | None = None
) -> VerificationRequiredResponse:
    if resend_in is None:
        resend_in = RESEND_COOLDOWN_SECONDS if code_sent else 0
    return VerificationRequiredResponse(
        email=email,
        verification_token=email_otp.create_verification_token(user_id),
        code_sent=code_sent,
        expires_in_seconds=OTP_EXPIRES_IN_SECONDS,
        resend_available_in_seconds=resend_in,
    )


async def send_and_describe(db: DbScope, outgoing: OutgoingCode) -> VerificationRequiredResponse:
    code_sent = await send(db, outgoing)
    return verification_required(outgoing.user_id, outgoing.email, code_sent=code_sent)


# ----------------------------------------------------------------------------
# Signing in before the email is verified
# ----------------------------------------------------------------------------
async def email_not_verified(db: DbScope, user: dict[str, Any], address: str) -> ApiError:
    """403 for somebody who signed in correctly but still has to enter a code.
    Sends one unless a working code is already in their inbox."""
    outgoing, waiting = await run_in_threadpool(_code_for_sign_in, db, user, address)
    if outgoing is not None:
        waiting = await send_and_describe(db, outgoing)
    return ApiError(
        status.HTTP_403_FORBIDDEN,
        EMAIL_NOT_VERIFIED,
        "Verify your email to continue.",
        **waiting.model_dump(),
    )


def _code_for_sign_in(
    db: DbScope, user: dict[str, Any], address: str
) -> tuple[OutgoingCode | None, VerificationRequiredResponse]:
    user_id, email = str(user["id"]), str(user["email"]).lower()
    with db() as conn:
        with conn.transaction(), conn.cursor() as cur:
            age = email_otp.live_code_age_seconds(cur, user_id)
        if age is not None:
            left = max(0, RESEND_COOLDOWN_SECONDS - age)
            return None, verification_required(user_id, email, code_sent=True, resend_in=left)
        nothing_sent = verification_required(user_id, email, code_sent=False)
        if not email_service.can_send():
            return None, nothing_sent
        try:
            take_send_slot(conn, email, address)
        except ApiError as exc:
            wait = exc.extra["retry_after_seconds"]
            return None, verification_required(user_id, email, code_sent=False, resend_in=wait)
        with conn.transaction(), conn.cursor() as cur:
            return new_code(cur, user), nothing_sent


# ----------------------------------------------------------------------------
# Routes
# ----------------------------------------------------------------------------
@router.post("/verify-email-otp", response_model=AuthResponse)
def verify_email_otp(
    payload: VerifyEmailOtpRequest,
    request: Request,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    guesses = limits.OTP_VERIFY_ADDRESS.key(rate_limit.client_ip(request))
    with rate_limit.count_failures(
        conn, guesses, is_failure=lambda exc: exc.status_code == status.HTTP_400_BAD_REQUEST
    ):
        user_id = _waiting_user_id(conn, payload.email, payload.verification_token)
        with conn.transaction(), conn.cursor() as cur:
            result = email_otp.redeem_code(cur, user_id, payload.otp)
        conn.commit()  # a wrong guess stays counted, whatever is raised below
        if result.outcome is Outcome.VERIFIED and result.user is not None:
            return session_response(result.user)
        if result.outcome is Outcome.EXPIRED:
            raise _bad_code("OTP_EXPIRED", OTP_EXPIRED_MESSAGE)
        if result.outcome is Outcome.LOCKED:
            raise _bad_code("OTP_LOCKED", OTP_LOCKED_MESSAGE, attempts_left=0)
        if result.attempts_left is None:
            raise _bad_code("OTP_INVALID", OTP_INVALID_MESSAGE)
        tries = "1 try" if result.attempts_left == 1 else f"{result.attempts_left} tries"
        raise _bad_code(
            "OTP_INVALID", f"{OTP_INVALID_MESSAGE} {tries} left.", attempts_left=result.attempts_left
        )


def _bad_code(code: str, message: str, **extra: Any) -> ApiError:
    return ApiError(status.HTTP_400_BAD_REQUEST, code, message, **extra)


def _waiting_user_id(conn: Connection[dict[str, Any]], email: str, token: str | None) -> str:
    """The account this code is for."""
    if token is not None:
        return str(_waiting_user_by_token(conn, email, token)["id"])
    with conn.cursor() as cur:
        user = users_repo.find_by_email(cur, email)
    if user is None or users_repo.is_email_verified(user):
        # Not a word about which of the two it is.
        raise _bad_code("OTP_INVALID", OTP_INVALID_MESSAGE)
    return str(user["id"])


def _waiting_user_by_token(conn: Connection[dict[str, Any]], email: str, token: str) -> dict[str, Any]:
    user_id = email_otp.verification_token_user_id(token)
    user = users_repo.find_by_id(conn, user_id) if user_id else None
    if user is None or str(user["email"]).lower() != email:
        raise ApiError(status.HTTP_409_CONFLICT, "SIGN_UP_ENDED", SIGN_UP_ENDED_MESSAGE)
    if users_repo.is_email_verified(user):
        raise ApiError(
            status.HTTP_409_CONFLICT, "EMAIL_ALREADY_VERIFIED", "This email is already verified. Please sign in."
        )
    return user


@router.post("/resend-email-otp", response_model=ResendEmailOtpResponse)
async def resend_email_otp(
    payload: ResendEmailOtpRequest,
    request: Request,
    db: DbScope = Depends(get_db_scope),
) -> ResendEmailOtpResponse:
    require_email_service()
    try:
        outgoing = await run_in_threadpool(_next_code, db, payload, rate_limit.client_ip(request))
    except (pg_errors.UndefinedColumn, pg_errors.UndefinedTable) as exc:
        raise migration_019_missing() from exc
    if outgoing is not None and not await send(db, outgoing):
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, "EMAIL_SEND_FAILED", SEND_FAILED_MESSAGE)
    return ResendEmailOtpResponse(
        email=payload.new_email or payload.email,
        expires_in_seconds=OTP_EXPIRES_IN_SECONDS,
        resend_available_in_seconds=RESEND_COOLDOWN_SECONDS,
    )


def _next_code(db: DbScope, payload: ResendEmailOtpRequest, address: str) -> OutgoingCode | None:
    """None when no account waits for this address; the caller does not say so."""
    with db() as conn:
        if payload.verification_token is not None:
            user = _waiting_user_by_token(conn, payload.email, payload.verification_token)
        else:
            with conn.cursor() as cur:
                user = users_repo.find_by_email(cur, payload.email)
            if user is not None and users_repo.is_email_verified(user):
                user = None
        target = payload.new_email or payload.email
        take_send_slot(conn, target, address)
        if user is None:
            return None
        try:
            with conn.transaction(), conn.cursor() as cur:
                if target != payload.email:
                    user = _move_sign_up(cur, user, target)
                return new_code(cur, user)
        except pg_errors.UniqueViolation as exc:
            raise ApiError(status.HTTP_409_CONFLICT, "EMAIL_TAKEN", EMAIL_TAKEN) from exc


def _move_sign_up(cur: Any, user: dict[str, Any], email: str) -> dict[str, Any]:
    if users_repo.email_taken(cur, email):
        raise ApiError(status.HTTP_409_CONFLICT, "EMAIL_TAKEN", EMAIL_TAKEN)
    users_repo.drop_unverified_sign_ups(cur, email, except_user_id=user["id"])
    moved = users_repo.set_unverified_email(cur, user["id"], email)
    if moved is None:  # verified in another tab just now
        raise ApiError(status.HTTP_409_CONFLICT, "SIGN_UP_ENDED", SIGN_UP_ENDED_MESSAGE)
    return moved
