"""FastAPI dependencies: the signed-in user and coarse role guards.

Use in other domains as `Depends(get_current_user)`, `Depends(require_booth)`
and so on. The guards check roles only; ownership of a booth, brand or order
is always the route's own job (see require_booth).

A device in Cashier Mode gets 403 CASHIER_MODE_LOCKED from all of them. The few
routes a booth helper needs use the `*_or_cashier` variants instead, and must
keep the caller to the booth in cashier_scope(user) (see cashier.py).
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

SIGN_IN_REQUIRED_MESSAGE = "Authentication required. Please provide a Bearer token."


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
        raise unauthorized(SIGN_IN_REQUIRED_MESSAGE)
    return authenticate_token(conn, credentials.credentials)


def get_optional_user_or_cashier(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> dict[str, Any] | None:
    if credentials is None or not credentials.credentials:
        return None
    return authenticate_token(conn, credentials.credentials, allow_cashier=True)


def get_user_or_cashier(
    user: dict[str, Any] | None = Depends(get_optional_user_or_cashier),
) -> dict[str, Any]:
    if user is None:
        raise unauthorized(SIGN_IN_REQUIRED_MESSAGE)
    return user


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
    return _booth_role(user)


def require_booth_or_cashier(user: dict[str, Any] = Depends(get_user_or_cashier)) -> dict[str, Any]:
    """require_booth that also lets a device in Cashier Mode through.

    NOT an authorization check either. On top of the ownership check, the route
    MUST keep a cashier to the booth it is locked to (require_event_in_scope,
    require_booth_in_scope) and hide sales totals from it.
    """
    return _booth_role(user)


def _booth_role(user: dict[str, Any]) -> dict[str, Any]:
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
