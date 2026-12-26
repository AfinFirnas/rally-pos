"""POS void: reverse one sale with the event's Organizer Admin PIN.

Booth owners always need the PIN; organizers only when they type one. Wrong
PINs count toward a per-user lockout that every API worker shares.

Lock order matches checkout: transaction row -> booth row -> visitor pass.
"""

from __future__ import annotations

from contextlib import AbstractContextManager, nullcontext
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor

from .. import limits, rate_limit
from ..api_error import ApiError
from ..digital.entitlements import revoke_for_sale
from ..events.repo import require_event
from ..events.visibility import participant_for_booth
from ..events.void_pin_storage import VoidPinUnreadable, decrypt_void_pin
from ..identity.cashier import require_booth_in_scope
from ..identity.roles import is_organizer
from ..schemas import EventParticipantOut, PosReverseResponse, TenantEventOut, TransactionOut
from ..services.standings_service import sync_transaction_standings
from . import sales_repo
from .booths_repo import attach_total_buyers_one, fetch_booth_with_owner
from .checkout import stock_out
from .line_items import attach_transaction_items_one
from .rules import evaluate_void_reversal, stamp_keep_minimum
from .stock import restore_stock
from .void_pin import (
    INVALID_VOID_PIN_MESSAGE,
    VOID_PIN_UNREADABLE_MESSAGE,
    void_pin_locked_message,
    void_pin_matches,
)

Row = dict[str, Any]

TRANSACTION_NOT_FOUND_MESSAGE = "Transaction not found."
NO_VOID_PERMISSION_MESSAGE = "You do not have permission to void this transaction."


class InvalidVoidPin(HTTPException):
    def __init__(self) -> None:
        super().__init__(status_code=status.HTTP_403_FORBIDDEN, detail=INVALID_VOID_PIN_MESSAGE)


@dataclass(frozen=True)
class PinCheck:
    """Whether this void request checks the PIN, and whose failures it counts."""

    provided_pin: str
    required: bool
    user_id: str

    @classmethod
    def for_request(cls, admin_void_pin: str | None, current_user: Row) -> "PinCheck":
        provided = (admin_void_pin or "").strip()
        return cls(
            provided_pin=provided,
            required=bool(provided) or not is_organizer(current_user),
            user_id=str(current_user["id"]),
        )

    def limit_guesses(self, conn: Connection[Row]) -> AbstractContextManager[None]:
        """Wrap the whole void in this, outside its transaction. The attempt
        counts before the PIN is compared, so parallel guesses gain nothing."""
        if not self.required:
            return nullcontext()
        return rate_limit.count_failures(
            conn,
            limits.VOID_PIN.key(self.user_id),
            limits.VOID_PIN_HOURLY.key(self.user_id),
            is_failure=lambda exc: isinstance(exc, InvalidVoidPin),
            message=void_pin_locked_message,
        )

    def verify(self, stored_pin: str) -> None:
        if not self.required:
            return
        try:
            expected_pin = decrypt_void_pin(stored_pin)
        except VoidPinUnreadable as exc:
            raise ApiError(
                status.HTTP_503_SERVICE_UNAVAILABLE, "VOID_PIN_UNREADABLE", VOID_PIN_UNREADABLE_MESSAGE
            ) from exc
        if not void_pin_matches(self.provided_pin, expected_pin):
            raise InvalidVoidPin()


def reverse_sale(cur: Cursor[Row], *, transaction_id: str, current_user: Row, pin: PinCheck) -> tuple[PosReverseResponse, Row]:
    """Void one sale inside the caller's transaction. Returns (response, original transaction row)."""
    tx = sales_repo.lock_transaction(cur, transaction_id)
    if not tx:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=TRANSACTION_NOT_FOUND_MESSAGE)

    event = require_event(cur, tx["event_id"])
    booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
    if not booth_row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth record not found.")
    owner_user_id = str(booth_row["owner_user_id"])
    if not is_organizer(current_user) and owner_user_id != str(current_user["id"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NO_VOID_PERMISSION_MESSAGE)
    require_booth_in_scope(current_user, booth_row["id"])
    pin.verify(event["admin_void_pin"])

    # An unclaimed walk-up sale has no visitor: only booth totals move.
    participant = None
    participant_txs: list[Row] = []
    booth_stamp = None
    if tx.get("participant_id") is not None:
        participant = sales_repo.fetch_participant(cur, tx["participant_id"], for_update=True)
        if not participant:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Participant record not found.")
        participant_txs = sales_repo.participant_transactions(
            cur, event_id=tx["event_id"], participant_id=tx["participant_id"]
        )
        booth_stamp = sales_repo.find_booth_stamp(
            cur, event_id=tx["event_id"], participant_id=tx["participant_id"], booth_id=tx["tenant_event_id"]
        )

    reversal = evaluate_void_reversal(
        tx_to_void=tx,
        event_min_stamp_spend_idr=stamp_keep_minimum(
            event_min_stamp_spend_idr=int(event["min_stamp_spend_idr"]),
            booth_stamp=booth_stamp,
            participant_transactions=participant_txs,
        ),
        participant_transactions=participant_txs,
        participant_has_booth_stamp=booth_stamp is not None,
    )
    if not reversal.valid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=reversal.error_reason or "Cannot void transaction.",
        )

    # Voids only flip the transaction status; transaction_items stay as the receipt.
    now = datetime.now(timezone.utc)
    cur.execute(
        """
        UPDATE public.transactions
        SET status = 'voided',
            is_flagged = FALSE,
            voided_at = %s,
            voided_by_user_id = %s
        WHERE id = %s
        RETURNING *
        """,
        (now, current_user["id"], tx["id"]),
    )
    voided_tx = attach_transaction_items_one(cur, cur.fetchone())
    # Phase 13: the sold units go back on the shelf (tracked items only).
    restored_stock = restore_stock(cur, tx["id"])
    # Phase 17b: its photo packs leave the buyer's My Collection.
    revoke_for_sale(cur, transaction_id=tx["id"], now=now)

    updated_participant = None
    if participant is not None:
        updated_participant = sales_repo.deduct_participant_spend(
            cur,
            participant["id"],
            actual_idr=reversal.deduct_actual_idr,
            leaderboard_idr=reversal.deduct_leaderboard_idr,
            now=now,
        )

    reversed_stamp_id: str | None = None
    if reversal.should_reverse_booth_stamp and booth_stamp:
        sales_repo.delete_stamp(cur, booth_stamp["id"])
        reversed_stamp_id = str(booth_stamp["id"])

    updated_booth = sales_repo.remove_booth_sale(
        cur,
        booth_row["id"],
        amount_idr=reversal.deduct_actual_idr,
        removed_stamps=1 if reversed_stamp_id else 0,
        now=now,
    )
    if participant is not None:
        sales_repo.remove_visitor_lifetime_spend(cur, participant["user_id"], reversal.deduct_actual_idr, now)
        sync_transaction_standings(cur, brand_id=booth_row["tenant_id"], participant=participant)
        updated_participant = participant_for_booth(
            cur, sales_repo.with_event_total(cur, updated_participant), current_user
        )
    sales_repo.remove_seller_lifetime_sales(cur, owner_user_id, reversal.deduct_actual_idr, now)

    response = PosReverseResponse(
        transaction=TransactionOut.model_validate(voided_tx),
        participant=EventParticipantOut.model_validate(updated_participant) if updated_participant else None,
        tenant_event=TenantEventOut.model_validate(attach_total_buyers_one(cur, updated_booth)),
        reversed_stamp_id=reversed_stamp_id,
        deduct_actual_idr=reversal.deduct_actual_idr,
        deduct_leaderboard_idr=reversal.deduct_leaderboard_idr,
        stock_items=stock_out(restored_stock),
    )
    return response, tx
