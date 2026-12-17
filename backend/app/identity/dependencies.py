"""FastAPI dependencies: the signed-in user and coarse role guards.

Use in other domains as `Depends(get_current_user)`, `Depends(require_booth)`
and so on. The guards check roles only; ownership of a booth, brand or order
is always the route's own job (see require_booth).
"""

from __future__ import annotations

from typing import Any

from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from psycopg import Connection

from ..database import get_db
from .roles import is_merchant, is_organizer
from .tokens import authenticate_token, unauthorized

bearer_scheme = HTTPBearer(auto_error=False)


def get_optional_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> dict[str, Any] | None:
    if credentials is None or not credentials.credentials:
        return None
    return authenticate_token(conn, credentials.credentials)


def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> dict[str, Any]:
    if credentials is None or not credentials.credentials:
        raise unauthorized("Authentication required. Please provide a Bearer token.")
    return authenticate_token(conn, credentials.credentials)


def require_attendee(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Authenticated attendee (any signed-in user)."""
    return user


def require_booth(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Coarse gate: the caller holds the global merchant (or organizer) role.

    NOT an authorization check. Any signed-in user can become a merchant by
    creating a Tenant profile (POST /api/tenants), so every route using this
    guard MUST also verify the caller owns the booth / brand / order it
    touches (or is an organizer). tests/test_security_hardening.py fails for a
    require_booth route that has no ownership check.
    """
    if not is_merchant(user) and not is_organizer(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tenant booth access required. Unlock a booth first.",
        )
    return user


def require_organizer(user: dict[str, Any] = Depends(get_current_user)) -> dict[str, Any]:
    """Authenticated event organizer (global 'organizer' role)."""
    if not is_organizer(user):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Organizer permissions required for this operation.",
        )
    return user
