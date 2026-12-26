"""Cashier Mode (Phase 25): a seller's device in the hands of a booth helper.

Locking swaps the device's session for one that names a row of
public.cashier_mode_locks. While that row exists the session can sell at one
booth and nothing else; unlocking with the PIN or the account password deletes
the row, and a session whose row is gone is signed out. Every signed-in route
refuses such a session unless it opts in (dependencies.py).

Only HMAC-SHA256(server secret, "lock id:PIN") is stored. Five wrong PINs in a
row start a 60 second cooldown.
"""

from __future__ import annotations

import hashlib
import hmac
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from fastapi import status
from psycopg import Connection, Cursor, errors as pg_errors

from ..api_error import ApiError
from ..config import settings
from .roles import BUYER, MERCHANT

Row = dict[str, Any]

LOCKED_CODE = "CASHIER_MODE_LOCKED"
LOCKED_MESSAGE = "This device is in Cashier Mode. Unlock it to use this."
MIGRATION_021_MISSING = (
    "Cashier Mode is not available yet: apply sql/migrations/021_phase25_cashier_mode.sql."
)

PIN_MAX_ATTEMPTS = 5
PIN_COOLDOWN = timedelta(seconds=60)

_CLAIMS = ("cashier_mode", "cashier_lock_id", "cashier_event_id", "cashier_brand_id")


@dataclass(frozen=True)
class CashierScope:
    """The one booth a locked device may work for."""

    lock_id: str
    event_id: str
    brand_id: str
    booth_id: str
    event_name: str
    brand_name: str
    booth_number: str
    locked_at: datetime


# ----------------------------------------------------------------------------
# What a cashier session may touch
# ----------------------------------------------------------------------------


def cashier_locked() -> ApiError:
    return ApiError(status.HTTP_403_FORBIDDEN, LOCKED_CODE, LOCKED_MESSAGE)


def cashier_scope(user: Mapping[str, Any] | None) -> CashierScope | None:
    """The booth the caller is locked to, or None for a normal session."""
    return user.get("cashier") if user is not None else None


def require_event_in_scope(user: Mapping[str, Any], event_id: Any) -> None:
    scope = cashier_scope(user)
    if scope is not None and _canonical(event_id) != scope.event_id:
        raise cashier_locked()


def require_booth_in_scope(user: Mapping[str, Any], booth_id: Any) -> None:
    scope = cashier_scope(user)
    if scope is not None and _canonical(booth_id) != scope.booth_id:
        raise cashier_locked()


def _canonical(value: Any) -> str | None:
    try:
        return str(uuid.UUID(str(value)))
    except ValueError:
        return None


def as_cashier(user: Row, scope: CashierScope) -> Row:
    """The seller's row as a cashier session gets it: no organizer powers, and
    nothing about the account that a helper has no use for."""
    return {
        **user,
        "email": "",
        "user_qr_code": "",
        "kyuucon_sub": None,
        "roles": [BUYER, MERCHANT],
        "event_roles": [],
        "active_view_mode": "merchant",
        "lifetime_actual_spent_idr": 0,
        "lifetime_sales_idr": 0,
        "events_count": 0,
        "earned_badges": [],
        "cashier": scope,
    }


# ----------------------------------------------------------------------------
# Session claims
# ----------------------------------------------------------------------------


def session_claims(*, lock_id: str, event_id: Any, brand_id: Any) -> dict[str, Any]:
    return {
        "cashier_mode": True,
        "cashier_lock_id": lock_id,
        "cashier_event_id": str(event_id),
        "cashier_brand_id": str(brand_id),
    }


def is_cashier_session(claims: Mapping[str, Any]) -> bool:
    """Any trace of a lock restricts the session, whatever the claim says."""
    return any(claim in claims for claim in _CLAIMS)


def find_scope(conn: Connection[Row], claims: Mapping[str, Any], user_id: Any) -> CashierScope | None:
    """The live lock these claims name, or None when it is gone: unlocked,
    expired, or the booth or its owner changed.

    For request authentication: runs outside any transaction block, so a
    rollback discards nothing but the failed lookup.
    """
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT l.id, l.event_id, l.brand_id, l.created_at,
                       te.id AS booth_id, te.booth_number, t.brand_name, e.name AS event_name
                FROM public.cashier_mode_locks l
                JOIN public.tenant_events te ON te.event_id = l.event_id AND te.tenant_id = l.brand_id
                JOIN public.tenants t ON t.id = l.brand_id AND t.owner_user_id = l.user_id
                JOIN public.events e ON e.id = l.event_id
                WHERE l.id = %s AND l.user_id = %s AND l.event_id = %s AND l.brand_id = %s
                  AND l.expires_at > NOW()
                """,
                (
                    claims.get("cashier_lock_id"),
                    user_id,
                    claims.get("cashier_event_id"),
                    claims.get("cashier_brand_id"),
                ),
            )
            row = cur.fetchone()
    except (pg_errors.UndefinedTable, pg_errors.DataError):
        conn.rollback()
        return None
    if row is None:
        return None
    return CashierScope(
        lock_id=str(row["id"]),
        event_id=str(row["event_id"]),
        brand_id=str(row["brand_id"]),
        booth_id=str(row["booth_id"]),
        event_name=row["event_name"],
        brand_name=row["brand_name"],
        booth_number=row["booth_number"],
        locked_at=row["created_at"],
    )


# ----------------------------------------------------------------------------
# Locks
# ----------------------------------------------------------------------------


def migration_021_missing() -> ApiError:
    return ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, "CASHIER_MODE_UNAVAILABLE", MIGRATION_021_MISSING)


def _pin_key() -> bytes:
    """From JWT_SECRET, but useless for forging session tokens."""
    return hmac.new(settings.jwt_secret.encode(), b"cashier-pin", hashlib.sha256).digest()


def hash_pin(lock_id: str, pin: str) -> str:
    return hmac.new(_pin_key(), f"{lock_id}:{pin}".encode(), hashlib.sha256).hexdigest()


def create_lock(cur: Cursor[Row], *, user_id: Any, booth: Row, pin: str, expires_at: datetime) -> str:
    """Store a lock for the caller's booth (a tenant_events row). Returns its id."""
    lock_id = str(uuid.uuid4())
    cur.execute("DELETE FROM public.cashier_mode_locks WHERE expires_at < NOW()")
    cur.execute(
        """
        INSERT INTO public.cashier_mode_locks (id, user_id, event_id, brand_id, pin_hash, expires_at)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (lock_id, user_id, booth["event_id"], booth["tenant_id"], hash_pin(lock_id, pin), expires_at),
    )
    return lock_id


def delete_lock(cur: Cursor[Row], lock_id: str) -> bool:
    """False when another request unlocked the device first."""
    cur.execute("DELETE FROM public.cashier_mode_locks WHERE id = %s RETURNING id", (lock_id,))
    return cur.fetchone() is not None


@dataclass(frozen=True)
class PinGuess:
    unlocked: bool = False
    attempts_left: int = 0
    # Set while the PIN pad is cooling down.
    retry_after: int = 0
    # This guess was compared and wrong (a guess during a cooldown is not).
    wrong: bool = False


def try_pin(cur: Cursor[Row], lock_id: str, pin: str) -> PinGuess | None:
    """Check one PIN and unlock when it is right. None when the lock is gone.

    The caller must commit whatever the outcome is: a wrong PIN has to stay
    counted. Guesses for one lock take turns, so parallel ones gain nothing.
    """
    cur.execute(
        """
        SELECT pin_hash, failed_attempts, locked_until,
               CEIL(EXTRACT(EPOCH FROM locked_until - clock_timestamp()))::INT AS wait_seconds
        FROM public.cashier_mode_locks
        WHERE id = %s
        FOR UPDATE
        """,
        (lock_id,),
    )
    lock = cur.fetchone()
    if lock is None:
        return None
    if (lock["wait_seconds"] or 0) > 0:
        return PinGuess(retry_after=lock["wait_seconds"])
    if hmac.compare_digest(hash_pin(lock_id, pin).encode(), str(lock["pin_hash"]).encode()):
        return PinGuess(unlocked=delete_lock(cur, lock_id))

    # A cooldown that is over starts the count again.
    failed = 1 if lock["locked_until"] is not None else lock["failed_attempts"] + 1
    cooldown = PIN_COOLDOWN if failed >= PIN_MAX_ATTEMPTS else None
    cur.execute(
        """
        UPDATE public.cashier_mode_locks
        SET failed_attempts = %s, locked_until = clock_timestamp() + %s::INTERVAL
        WHERE id = %s
        """,
        (failed, cooldown, lock_id),
    )
    return PinGuess(
        wrong=True,
        attempts_left=max(0, PIN_MAX_ATTEMPTS - failed),
        retry_after=int(cooldown.total_seconds()) if cooldown else 0,
    )
