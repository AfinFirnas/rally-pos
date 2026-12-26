"""Small helpers shared by the /api/auth route modules."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from psycopg import errors as pg_errors

from ...schemas import AuthResponse, CashierSessionOut, UserEnvelope, UserOut
from ..cashier import CashierScope, cashier_scope
from ..display_names import DISPLAY_NAME_TAKEN
from ..tokens import create_access_token

EMAIL_TAKEN = "An account with this email already exists."


def session_response(user: dict[str, Any]) -> AuthResponse:
    """A fresh RallyPOS session for `user` (a row with roles attached)."""
    return AuthResponse(token=create_access_token(user), user=UserOut.model_validate(user))


def cashier_out(scope: CashierScope) -> CashierSessionOut:
    return CashierSessionOut(
        event_id=scope.event_id,
        event_name=scope.event_name,
        brand_id=scope.brand_id,
        brand_name=scope.brand_name,
        booth_id=scope.booth_id,
        booth_number=scope.booth_number,
        locked_at=scope.locked_at,
    )


def user_envelope(user: dict[str, Any]) -> UserEnvelope:
    scope = cashier_scope(user)
    return UserEnvelope(user=UserOut.model_validate(user), cashier=cashier_out(scope) if scope else None)


def conflict(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)


def conflict_from_unique_violation(exc: pg_errors.UniqueViolation, *, otherwise: str) -> HTTPException:
    """409 for a race lost between our "is it free?" check and the write.

    The display-name index wins when it is the one that fired; any other
    unique violation (email, KYUUCON sub) gets `otherwise`.
    """
    text = str(exc)
    if "username" in text or "display_name" in text:
        return conflict(DISPLAY_NAME_TAKEN)
    return conflict(otherwise)
