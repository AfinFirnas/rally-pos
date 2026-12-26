"""Walk-up Claim Receipts (Phase 10, migration 006).

claim_walk_up_sale     a signed-in visitor binds a walk-up sale to their pass
revoke_walk_up_claim   the booth (or an organizer) undoes a sniped claim and
                       re-issues the QR

Lock order matches POS void: transaction row -> booth row -> visitor pass, so
claim, revoke, void and checkout never deadlock each other.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor, errors as pg_errors

from ..config import bounties_enabled
from ..digital.entitlements import grant_for_sale, revoke_for_sale, unlocked_by_sale
from ..events.attendance import enroll_visitor, is_open_event, with_attendee_badge
from ..events.repo import fetch_event
from ..events.ticket_verification import verify_participant_pass
from ..events.visibility import participant_for_booth
from ..identity.cashier import require_booth_in_scope
from ..identity.roles import is_organizer
from ..schemas import (
    ClaimOrderResponse,
    EventParticipantOut,
    RevokeClaimResponse,
    StampOut,
    TenantEventOut,
    TicketVerificationOut,
    TransactionOut,
)
from ..services.standings_service import sync_transaction_standings
from ..services.ticketing import TICKET_NOT_LINKED_MESSAGE, load_enabled_config, raise_for_outcome
from . import sales_repo
from .booths_repo import attach_total_buyers_one, fetch_booth_with_owner, strip_owner_columns
from .checkout import unlocked_albums_out
from .line_items import attach_transaction_items_one
from .rules import calculate_dual_idr_checkout, evaluate_void_reversal, parse_timestamp, stamp_keep_minimum
from .walkup import (
    CLAIM_EXPIRED_MESSAGE,
    CLAIM_NOT_FOUND_MESSAGE,
    CLAIM_TAKEN_MESSAGE,
    CLAIM_VOIDED_MESSAGE,
    NOT_WALK_UP_MESSAGE,
    check_in_required_message,
    claim_expiry,
    merge_flag_reasons,
    migration_006_missing,
    new_claim_token,
    public_handle,
)

Row = dict[str, Any]
Notices = list[tuple[str, dict[str, Any]]]

ORDER_NOT_FOUND_MESSAGE = "Order not found."
NO_ORDER_PERMISSION_MESSAGE = "You do not have permission to manage this booth's orders."


def _not_found(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)


def _lock_transaction_by_token(cur: Cursor[Row], token: str) -> Row | None:
    try:
        cur.execute("SELECT * FROM public.transactions WHERE claim_token = %s FOR UPDATE", (token,))
    except pg_errors.UndefinedColumn as exc:
        raise migration_006_missing() from exc
    return cur.fetchone()


def _booth_stamp(cur: Cursor[Row], tx: Row, participant_id: Any) -> Row | None:
    return sales_repo.find_booth_stamp(
        cur, event_id=tx["event_id"], participant_id=participant_id, booth_id=tx["tenant_event_id"]
    )


def _claim_response(
    cur: Cursor[Row],
    *,
    tx: Row,
    participant: Row,
    event: Row,
    booth_row: Row,
    unlocked_stamp: Row | None,
    already_had_stamp: bool,
    newly_claimed: bool,
    joined_event: bool = False,
) -> ClaimOrderResponse:
    participant = with_attendee_badge(cur, sales_repo.with_event_total(cur, participant))
    return ClaimOrderResponse(
        transaction=TransactionOut.model_validate(attach_transaction_items_one(cur, tx)),
        participant=EventParticipantOut.model_validate(participant),
        event_id=str(event["id"]),
        event_name=str(event["name"]),
        tenant_event_id=str(booth_row["id"]),
        booth_number=str(booth_row["booth_number"]),
        brand_name=str(booth_row["brand_name"]),
        unlocked_stamp=StampOut.model_validate(unlocked_stamp) if unlocked_stamp else None,
        already_had_stamp=already_had_stamp,
        stamp_min_spend_idr=int(event["min_stamp_spend_idr"]),
        hidden_bounty_triggered=bool(tx["hit_hidden_bounty"]),
        hidden_bounty_bonus_idr=int(tx["hidden_bounty_bonus_idr"]),
        newly_claimed=newly_claimed,
        joined_event=joined_event,
        unlocked_albums=unlocked_albums_out(unlocked_by_sale(cur, tx["id"])),
    )


# ----------------------------------------------------------------------------
# Claim
# ----------------------------------------------------------------------------
def verify_claimant_ticket(conn: Connection[Row], *, token: str, user_id: str) -> TicketVerificationOut | None:
    """Phase 12: fresh external-ticket lookup BEFORE the claim token is locked.

    Only for a claim that would otherwise succeed (unclaimed, unexpired,
    caller has a pass) on a ticket-only event that verifies tickets. A rejected ticket is
    403; an unavailable provider is 503 under the strict policy. Either way
    nothing was locked or consumed, so the visitor can retry the same token.
    Every other case returns None and the locked path decides.
    """
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT event_id, participant_id, status,
                           (claim_expires_at IS NOT NULL AND claim_expires_at > NOW()) AS claimable
                    FROM public.transactions
                    WHERE claim_token = %s
                    """,
                    (token,),
                )
                tx = cur.fetchone()
                if not tx or tx["participant_id"] is not None or tx["status"] == "voided" or not tx["claimable"]:
                    return None
                event = fetch_event(cur, tx["event_id"])
                if not event or is_open_event(event):
                    return None
                participant = sales_repo.fetch_participant_for_user(cur, event_id=tx["event_id"], user_id=user_id)
    except pg_errors.UndefinedColumn:
        return None  # migration 006 missing: the locked path reports it
    if not participant:
        return None
    event_id = str(tx["event_id"])
    config = load_enabled_config(event_id, conn)
    if config is None:
        return None
    verification, outcome = verify_participant_pass(
        participant, event_id=event_id, trigger_source="claim_receipt_qr", config=config
    )
    if outcome is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=TICKET_NOT_LINKED_MESSAGE)
    raise_for_outcome(outcome)
    return verification


def claim_walk_up_sale(cur: Cursor[Row], *, token: str, current_user: Row) -> tuple[ClaimOrderResponse, Notices]:
    """Bind the walk-up sale behind `token` to the caller's pass. Returns (response, live notices)."""
    user_id = str(current_user["id"])
    tx = _lock_transaction_by_token(cur, token)
    if not tx:
        raise _not_found(CLAIM_NOT_FOUND_MESSAGE)

    event = fetch_event(cur, tx["event_id"])
    booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
    if not event or not booth_row:
        raise _not_found(CLAIM_NOT_FOUND_MESSAGE)

    if tx["status"] == "voided":
        raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_VOIDED_MESSAGE)

    if tx["participant_id"] is not None:
        owner = sales_repo.fetch_participant(cur, tx["participant_id"])
        if owner and str(owner["user_id"]) == user_id:
            # Re-opening a receipt you already claimed shows it again.
            response = _claim_response(
                cur,
                tx=tx,
                participant=owner,
                event=event,
                booth_row=booth_row,
                unlocked_stamp=_booth_stamp(cur, tx, owner["id"]),
                already_had_stamp=False,
                newly_claimed=False,
            )
            return response, []
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=CLAIM_TAKEN_MESSAGE)

    cur.execute("SELECT NOW() AS now")
    db_now = cur.fetchone()["now"]
    if tx["claim_expires_at"] is None or tx["claim_expires_at"] <= db_now:
        raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_EXPIRED_MESSAGE)

    # The claim itself is the visitor's way into an open event. A ticket-only
    # event needs its ticket first; the token is not used up.
    participant = sales_repo.fetch_participant_for_user(cur, event_id=tx["event_id"], user_id=user_id, for_update=True)
    joins_now = participant is None and is_open_event(event)
    if joins_now:
        participant = enroll_visitor(
            cur, event_id=tx["event_id"], user_id=user_id, now=datetime.now(timezone.utc)
        )
    if not participant:
        raise HTTPException(
            status_code=status.HTTP_428_PRECONDITION_REQUIRED,
            detail=check_in_required_message(str(event["name"])),
        )

    # Dual-IDR credit as of the moment of sale (cold-booth window); no
    # cooldown: the sale already happened.
    recent_participant_txs = sales_repo.participant_transactions(
        cur, event_id=tx["event_id"], participant_id=participant["id"], limit=100
    )
    existing_stamp = _booth_stamp(cur, tx, participant["id"])
    calc = calculate_dual_idr_checkout(
        actual_amount_idr=int(tx["actual_amount_idr"]),
        event=event,
        participant=participant,
        tenant=strip_owner_columns(booth_row),
        recent_participant_txs=recent_participant_txs,
        recent_tenant_txs=None,
        existing_booth_stamp=existing_stamp is not None,
        now=parse_timestamp(tx["created_at"]),
        cooldown_seconds=0,
        bounties_enabled=bounties_enabled(),
    )

    now = datetime.now(timezone.utc)
    # Atomic bind: only an unclaimed, unvoided, unexpired token matches.
    cur.execute(
        """
        UPDATE public.transactions
        SET participant_id = %s,
            claimed_at = NOW(),
            leaderboard_amount_idr = %s,
            multiplier_applied = %s,
            hit_hidden_bounty = %s,
            hidden_bounty_bonus_idr = %s,
            is_flagged = is_flagged OR %s,
            flag_reason = %s
        WHERE id = %s
          AND claim_token = %s
          AND participant_id IS NULL
          AND status <> 'voided'
          AND claim_expires_at > NOW()
        RETURNING *
        """,
        (
            participant["id"],
            calc.leaderboard_amount_idr,
            calc.multiplier_applied,
            calc.hidden_bounty_triggered,
            calc.hidden_bounty_bonus_idr,
            calc.cooldown.is_flagged,
            merge_flag_reasons(tx.get("flag_reason"), calc.cooldown.flag_description),
            tx["id"],
            token,
        ),
    )
    claimed_tx = cur.fetchone()
    if not claimed_tx:  # defensive: the row lock makes this unreachable
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=CLAIM_TAKEN_MESSAGE)

    cur.execute(
        """
        UPDATE public.event_participants
        SET actual_spent_idr = actual_spent_idr + %s,
            leaderboard_idr = leaderboard_idr + %s,
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (calc.actual_amount_idr, calc.leaderboard_amount_idr, now, participant["id"]),
    )
    updated_participant = cur.fetchone()
    sales_repo.add_visitor_lifetime_spend(cur, user_id, calc.actual_amount_idr, now)

    unlocked_stamp = None
    if calc.should_unlock_booth_stamp:
        unlocked_stamp = sales_repo.insert_booth_stamp(
            cur, event_id=tx["event_id"], participant_id=participant["id"], booth_id=tx["tenant_event_id"], now=now
        )
        if unlocked_stamp is not None:
            sales_repo.add_booth_stamp_count(cur, tx["tenant_event_id"], now=now)

    grant_for_sale(cur, transaction=claimed_tx, user_id=user_id, now=now)
    sync_transaction_standings(cur, brand_id=booth_row["tenant_id"], participant=updated_participant)
    response = _claim_response(
        cur,
        tx=claimed_tx,
        participant=updated_participant,
        event=event,
        booth_row=booth_row,
        unlocked_stamp=unlocked_stamp,
        already_had_stamp=existing_stamp is not None,
        newly_claimed=True,
        joined_event=joins_now,
    )

    notice = {"transaction_id": str(tx["id"]), "tenant_event_id": str(tx["tenant_event_id"])}
    claimed_notice = {
        **notice,
        "order_id": str(tx["id"]),
        "booth_id": str(tx["tenant_event_id"]),
        "visitor_username": public_handle(current_user),
        "claimed_at": response.transaction.claimed_at,
    }
    notices: Notices = [("order.claimed", claimed_notice)]
    if response.hidden_bounty_triggered:
        notices.append(("bounty.triggered", notice))
    return response, notices


# ----------------------------------------------------------------------------
# Revoke
# ----------------------------------------------------------------------------
def parse_order_id(order_id: str) -> str:
    try:
        return str(uuid.UUID(order_id))
    except ValueError as exc:
        raise _not_found(ORDER_NOT_FOUND_MESSAGE) from exc


def revoke_walk_up_claim(cur: Cursor[Row], *, order_id: str, current_user: Row) -> tuple[RevokeClaimResponse, Row]:
    """Undo a walk-up claim and re-issue a fresh token. Returns (response, original transaction row).

    Reverses exactly what the claim credited: the visitor's Dual-IDR balances
    and lifetime spend, any photo packs, and the booth stamp unless another
    completed sale of theirs at this booth still meets the stamp minimum.
    """
    tx = sales_repo.lock_transaction(cur, order_id)
    if not tx:
        raise _not_found(ORDER_NOT_FOUND_MESSAGE)

    booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
    if not booth_row:
        raise _not_found(ORDER_NOT_FOUND_MESSAGE)
    if not is_organizer(current_user) and str(booth_row["owner_user_id"]) != str(current_user["id"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NO_ORDER_PERMISSION_MESSAGE)
    require_booth_in_scope(current_user, booth_row["id"])
    if "claim_token" not in tx:
        raise migration_006_missing()
    if tx["claim_token"] is None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=NOT_WALK_UP_MESSAGE)
    if tx["status"] == "voided":
        raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_VOIDED_MESSAGE)

    event = fetch_event(cur, tx["event_id"])
    now = datetime.now(timezone.utc)

    updated_participant = None
    reversed_stamp_id: str | None = None
    if tx["participant_id"] is not None:
        updated_participant, reversed_stamp_id = _uncredit_claimant(cur, tx=tx, event=event, now=now)
        revoke_for_sale(cur, transaction_id=tx["id"], now=now)

    claim_token = new_claim_token()
    cur.execute(
        """
        UPDATE public.transactions
        SET participant_id = NULL,
            claimed_at = NULL,
            claim_token = %s,
            claim_expires_at = %s,
            leaderboard_amount_idr = actual_amount_idr,
            multiplier_applied = 1.00,
            hit_hidden_bounty = FALSE,
            hidden_bounty_bonus_idr = 0
        WHERE id = %s
        RETURNING *
        """,
        (claim_token, claim_expiry(now), tx["id"]),
    )
    reissued = attach_transaction_items_one(cur, cur.fetchone())
    if updated_participant is not None:
        sync_transaction_standings(cur, brand_id=booth_row["tenant_id"], participant=updated_participant)
        updated_participant = participant_for_booth(
            cur, sales_repo.with_event_total(cur, updated_participant), current_user
        )
    cur.execute("SELECT * FROM public.tenant_events WHERE id = %s", (tx["tenant_event_id"],))
    booth = attach_total_buyers_one(cur, cur.fetchone())

    tx_out = TransactionOut.model_validate(reissued)
    response = RevokeClaimResponse(
        transaction=tx_out,
        tenant_event=TenantEventOut.model_validate(booth),
        claim_token=claim_token,
        claim_expires_at=tx_out.claim_expires_at or "",
        participant=EventParticipantOut.model_validate(updated_participant) if updated_participant else None,
        reversed_stamp_id=reversed_stamp_id,
    )
    return response, tx


def _uncredit_claimant(cur: Cursor[Row], *, tx: Row, event: Row, now: datetime) -> tuple[Row | None, str | None]:
    """Take back what the claim credited. Returns (updated pass, reversed stamp id)."""
    participant = sales_repo.fetch_participant(cur, tx["participant_id"], for_update=True)
    participant_txs = sales_repo.participant_transactions(
        cur, event_id=tx["event_id"], participant_id=tx["participant_id"]
    )
    booth_stamp = _booth_stamp(cur, tx, tx["participant_id"])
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
    reversed_stamp_id: str | None = None
    if reversal.should_reverse_booth_stamp and booth_stamp:
        sales_repo.delete_stamp(cur, booth_stamp["id"])
        reversed_stamp_id = str(booth_stamp["id"])
        sales_repo.remove_booth_stamp_count(cur, tx["tenant_event_id"], now=now)
    updated_participant = sales_repo.deduct_participant_spend(
        cur,
        tx["participant_id"],
        actual_idr=reversal.deduct_actual_idr,
        leaderboard_idr=reversal.deduct_leaderboard_idr,
        now=now,
    )
    if participant is not None:
        sales_repo.remove_visitor_lifetime_spend(cur, participant["user_id"], reversal.deduct_actual_idr, now)
    return updated_participant, reversed_stamp_id
