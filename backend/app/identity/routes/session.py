"""Password sign-in, registration, demo sign-in, "who am I" and sign-out."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials
from psycopg import Connection, Cursor, errors as pg_errors

from ...config import settings
from ...database import get_db
from ...schemas import (
    AuthResponse,
    DemoAuthRequest,
    LoginRequest,
    OkResponse,
    RegisterRequest,
    UserEnvelope,
)
from .. import users_repo
from ..dependencies import bearer_scheme, get_current_user
from ..display_names import DISPLAY_NAME_TAKEN
from ..passwords import hash_password, verify_password
from ..tokens import revoke_token
from .common import EMAIL_TAKEN, conflict, conflict_from_unique_violation, session_response, user_envelope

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


@router.post("/login", response_model=AuthResponse)
def login(
    payload: LoginRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    with conn.cursor() as cur:
        user = users_repo.find_by_email(cur, payload.email.strip())

    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="No account found with that email. Try Demo Preview or Create Account.",
        )
    if not verify_password(payload.password, user.get("password_hash") or ""):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Incorrect password.")
    return session_response(user)


@router.post("/register", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def register(
    payload: RegisterRequest,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> AuthResponse:
    email = payload.email.strip().lower()
    username = payload.username  # trimmed + validated by RegisterRequest
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if users_repo.email_taken(cur, email):
                    raise conflict(EMAIL_TAKEN)
                if users_repo.display_name_taken(cur, username):
                    raise conflict(DISPLAY_NAME_TAKEN)
                user = users_repo.insert_visitor(
                    cur, email=email, username=username, password_hash=hash_password(payload.password)
                )
    except pg_errors.UniqueViolation as exc:
        raise conflict_from_unique_violation(exc, otherwise=EMAIL_TAKEN) from exc
    return session_response(user)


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
        )
    user = users_repo.fetch_by_id(cur, DEMO_PRESET_USER_IDS[preset])
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Demo account could not be found. Run seed.sql first.",
        )
    return user


@router.get("/me", response_model=UserEnvelope)
def get_me(current_user: dict[str, Any] = Depends(get_current_user)) -> UserEnvelope:
    return user_envelope(current_user)


@router.post("/logout", response_model=OkResponse)
def logout(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> OkResponse:
    if credentials and credentials.credentials:
        revoke_token(conn, credentials.credentials)
    return OkResponse(ok=True)
