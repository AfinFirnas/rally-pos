"""Walk-up Claim Receipts (Phase 10, migration 006).

POST /api/orders/claim                     a signed-in visitor binds a walk-up sale
POST /api/orders/{order_id}/revoke-claim   the booth (or an organizer) undoes a
                                           sniped claim and re-issues the QR

Lock order matches POS void: transaction row -> booth row -> visitor pass, so
claim, revoke, void and checkout never deadlock each other.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, Cursor, errors as pg_errors

from ..database import get_db
from ..ledger import calculate_dual_idr_checkout, evaluate_void_reversal, parse_timestamp
from ..live_events import commit_and_publish
from ..roles import is_organizer
from ..schemas import (
    TicketVerificationOut,
    ClaimOrderRequest,
    ClaimOrderResponse,
    EventParticipantOut,
    RevokeClaimResponse,
    StampOut,
    TenantEventOut,
    TransactionOut,
)
from ..security import get_current_user, require_booth
from ..services.ticketing import TICKET_NOT_LINKED_MESSAGE, load_enabled_config, raise_for_outcome
from .ticketing import verify_participant_pass
from ..tenant_stats import (
    attach_total_buyers_one,
    attach_transaction_items_one,
    fetch_booth_with_owner,
    strip_owner_columns,
)
from ..walkup import (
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

router = APIRouter(prefix="/api/orders", tags=["orders"])

ORDER_NOT_FOUND_MESSAGE = "Order not found."


def _lock_transaction_by_token(cur: Cursor[dict[str, Any]], token: str) -> dict[str, Any] | None:
    try:
        cur.execute(
            "SELECT * FROM public.transactions WHERE claim_token = %s FOR UPDATE",
            (token,),
        )
    except pg_errors.UndefinedColumn as exc:
        raise migration_006_missing() from exc
    return cur.fetchone()


def _booth_stamp(cur: Cursor[dict[str, Any]], tx: dict[str, Any], participant_id: Any) -> dict[str, Any] | None:
    cur.execute(
        """
        SELECT * FROM public.stamps
        WHERE event_id = %s
          AND participant_id = %s
          AND tenant_event_id = %s
          AND stamp_type = 'booth'
        LIMIT 1
        """,
        (tx["event_id"], participant_id, tx["tenant_event_id"]),
    )
    return cur.fetchone()


def _claim_response(
    cur: Cursor[dict[str, Any]],
    *,
    tx: dict[str, Any],
    participant: dict[str, Any],
    event: dict[str, Any],
    booth_row: dict[str, Any],
    unlocked_stamp: dict[str, Any] | None,
    already_had_stamp: bool,
    newly_claimed: bool,
) -> ClaimOrderResponse:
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
    )


def _verify_claimant_ticket(
    conn: Connection[dict[str, Any]], *, token: str, user_id: str
) -> TicketVerificationOut | None:
    """Phase 12: fresh external-ticket lookup BEFORE the claim token is locked.

    Only for a claim that would otherwise succeed (unclaimed, unexpired,
    caller has a pass) on an event that verifies tickets. A rejected ticket is
    403; an unavailable provider is 503 under the strict policy. Either way
    nothing was locked or consumed, so the visitor can retry the same token.
    Every other case returns None and the locked path below decides.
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
                cur.execute(
                    "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s",
                    (tx["event_id"], user_id),
                )
                participant = cur.fetchone()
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


# ----------------------------------------------------------------------------
# POST /api/orders/claim
# ----------------------------------------------------------------------------
@router.post("/claim", response_model=ClaimOrderResponse)
def claim_order(
    payload: ClaimOrderRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ClaimOrderResponse:
    """Bind an unclaimed walk-up sale to the caller's pass for that event.

    404 unknown token · 409 claimed by someone else · 410 expired or voided ·
    428 caller has no pass for the event yet (the token is NOT consumed: check
    in, then retry while it is still valid). Re-opening a receipt you already
    claimed returns it again with newly_claimed = false.

    Phase 12: on an event that verifies tickets, the caller's external ticket
    is looked up first: 403 if it is rejected, 503 if the provider is down
    (strict policy). Neither consumes the token.
    """
    token = payload.claim_token.strip()
    user_id = str(current_user["id"])
    notices: list[tuple[str, dict[str, Any]]] = []
    ticket_verification = _verify_claimant_ticket(conn, token=token, user_id=user_id)

    with conn.transaction():
        with conn.cursor() as cur:
            tx = _lock_transaction_by_token(cur, token)
            if not tx:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=CLAIM_NOT_FOUND_MESSAGE)

            cur.execute("SELECT * FROM public.events WHERE id = %s", (tx["event_id"],))
            event = cur.fetchone()
            booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
            if not event or not booth_row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=CLAIM_NOT_FOUND_MESSAGE)

            if tx["status"] == "voided":
                raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_VOIDED_MESSAGE)

            if tx["participant_id"] is not None:
                cur.execute("SELECT * FROM public.event_participants WHERE id = %s", (tx["participant_id"],))
                owner = cur.fetchone()
                if owner and str(owner["user_id"]) == user_id:
                    stamp = _booth_stamp(cur, tx, owner["id"])
                    return _claim_response(
                        cur,
                        tx=tx,
                        participant=owner,
                        event=event,
                        booth_row=booth_row,
                        unlocked_stamp=stamp,
                        already_had_stamp=False,
                        newly_claimed=False,
                    )
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=CLAIM_TAKEN_MESSAGE)

            cur.execute("SELECT NOW() AS now")
            db_now = cur.fetchone()["now"]
            if tx["claim_expires_at"] is None or tx["claim_expires_at"] <= db_now:
                raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_EXPIRED_MESSAGE)

            # Event passes come from Event Ticket Codes; a claim cannot mint one.
            cur.execute(
                """
                SELECT * FROM public.event_participants
                WHERE event_id = %s AND user_id = %s
                FOR UPDATE
                """,
                (tx["event_id"], user_id),
            )
            participant = cur.fetchone()
            if not participant:
                raise HTTPException(
                    status_code=status.HTTP_428_PRECONDITION_REQUIRED,
                    detail=check_in_required_message(str(event["name"])),
                )

            # Dual-IDR credit as of the moment of sale (cold-booth window,
            # 60-minute streak); no cooldown: the sale already happened.
            cur.execute(
                """
                SELECT * FROM public.transactions
                WHERE event_id = %s AND participant_id = %s
                ORDER BY created_at DESC
                LIMIT 100
                """,
                (tx["event_id"], participant["id"]),
            )
            recent_participant_txs = cur.fetchall()
            existing_stamp = _booth_stamp(cur, tx, participant["id"])
            sale_at = parse_timestamp(tx["created_at"])
            calc = calculate_dual_idr_checkout(
                actual_amount_idr=int(tx["actual_amount_idr"]),
                event=event,
                participant=participant,
                tenant=strip_owner_columns(booth_row),
                recent_participant_txs=recent_participant_txs,
                recent_tenant_txs=None,
                existing_booth_stamp=existing_stamp is not None,
                now=sale_at,
                cooldown_seconds=0,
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
                    streak_expires_at = %s,
                    updated_at = %s
                WHERE id = %s
                RETURNING *
                """,
                (
                    calc.actual_amount_idr,
                    calc.leaderboard_amount_idr,
                    calc.new_streak_expires_at,
                    now,
                    participant["id"],
                ),
            )
            updated_participant = cur.fetchone()

            cur.execute(
                """
                UPDATE public.users
                SET lifetime_actual_spent_idr = lifetime_actual_spent_idr + %s,
                    updated_at = %s
                WHERE id = %s
                """,
                (calc.actual_amount_idr, now, user_id),
            )

            unlocked_stamp = None
            if calc.should_unlock_booth_stamp:
                cur.execute(
                    """
                    INSERT INTO public.stamps (id, event_id, participant_id, tenant_event_id, stamp_type, unlocked_at)
                    VALUES (%s, %s, %s, %s, 'booth', %s)
                    ON CONFLICT (participant_id, tenant_event_id)
                        WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
                        DO NOTHING
                    RETURNING *
                    """,
                    (str(uuid.uuid4()), tx["event_id"], participant["id"], tx["tenant_event_id"], now),
                )
                unlocked_stamp = cur.fetchone()
                if unlocked_stamp is not None:
                    cur.execute(
                        """
                        UPDATE public.tenant_events
                        SET unique_stamps_count = unique_stamps_count + 1,
                            updated_at = %s
                        WHERE id = %s
                        """,
                        (now, tx["tenant_event_id"]),
                    )

            response = _claim_response(
                cur,
                tx=claimed_tx,
                participant=updated_participant,
                event=event,
                booth_row=booth_row,
                unlocked_stamp=unlocked_stamp,
                already_had_stamp=existing_stamp is not None,
                newly_claimed=True,
            )
            response.ticket_verification = ticket_verification

    notice = {"transaction_id": str(tx["id"]), "tenant_event_id": str(tx["tenant_event_id"])}
    notices.append(
        (
            "order.claimed",
            {
                **notice,
                "order_id": str(tx["id"]),
                "booth_id": str(tx["tenant_event_id"]),
                "visitor_username": public_handle(current_user),
                "claimed_at": response.transaction.claimed_at,
            },
        )
    )
    if response.hidden_bounty_triggered:
        notices.append(("bounty.triggered", notice))
    commit_and_publish(conn, tx["event_id"], notices)
    return response


# ----------------------------------------------------------------------------
# POST /api/orders/{order_id}/revoke-claim
# ----------------------------------------------------------------------------
@router.post("/{order_id}/revoke-claim", response_model=RevokeClaimResponse)
def revoke_claim(
    order_id: str,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> RevokeClaimResponse:
    """Undo a walk-up claim (e.g. a bystander scanned the QR) and re-issue it.

    Reverses exactly what the claim credited: the visitor's Dual-IDR balances
    and lifetime spend, and the booth stamp unless another completed sale of
    theirs at this booth still meets the stamp minimum. The order becomes an
    unclaimed walk-up sale again with a fresh 3-minute token. Also re-issues an
    expired, never-claimed token. Booth owner or organizer only.
    """
    try:
        order_uuid = str(uuid.UUID(order_id))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=ORDER_NOT_FOUND_MESSAGE) from exc

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM public.transactions WHERE id = %s FOR UPDATE", (order_uuid,))
            tx = cur.fetchone()
            if not tx:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=ORDER_NOT_FOUND_MESSAGE)

            booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
            if not booth_row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=ORDER_NOT_FOUND_MESSAGE)
            if not is_organizer(current_user) and str(booth_row["owner_user_id"]) != str(current_user["id"]):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You do not have permission to manage this booth's orders.",
                )
            if "claim_token" not in tx:
                raise migration_006_missing()
            if tx["claim_token"] is None:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=NOT_WALK_UP_MESSAGE)
            if tx["status"] == "voided":
                raise HTTPException(status_code=status.HTTP_410_GONE, detail=CLAIM_VOIDED_MESSAGE)

            cur.execute("SELECT * FROM public.events WHERE id = %s", (tx["event_id"],))
            event = cur.fetchone()
            now = datetime.now(timezone.utc)

            updated_participant = None
            reversed_stamp_id: str | None = None
            if tx["participant_id"] is not None:
                cur.execute(
                    "SELECT * FROM public.event_participants WHERE id = %s FOR UPDATE",
                    (tx["participant_id"],),
                )
                participant = cur.fetchone()
                cur.execute(
                    "SELECT * FROM public.transactions WHERE event_id = %s AND participant_id = %s",
                    (tx["event_id"], tx["participant_id"]),
                )
                participant_txs = cur.fetchall()
                booth_stamp = _booth_stamp(cur, tx, tx["participant_id"])
                reversal = evaluate_void_reversal(
                    tx_to_void=tx,
                    event_min_stamp_spend_idr=int(event["min_stamp_spend_idr"]),
                    participant_transactions=participant_txs,
                    participant_has_booth_stamp=booth_stamp is not None,
                )
                if reversal.should_reverse_booth_stamp and booth_stamp:
                    cur.execute("DELETE FROM public.stamps WHERE id = %s", (booth_stamp["id"],))
                    reversed_stamp_id = str(booth_stamp["id"])
                    cur.execute(
                        """
                        UPDATE public.tenant_events
                        SET unique_stamps_count = GREATEST(0, unique_stamps_count - 1),
                            updated_at = %s
                        WHERE id = %s
                        """,
                        (now, tx["tenant_event_id"]),
                    )
                cur.execute(
                    """
                    UPDATE public.event_participants
                    SET actual_spent_idr = GREATEST(0, actual_spent_idr - %s),
                        leaderboard_idr = GREATEST(0, leaderboard_idr - %s),
                        updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (reversal.deduct_actual_idr, reversal.deduct_leaderboard_idr, now, tx["participant_id"]),
                )
                updated_participant = cur.fetchone()
                if participant is not None:
                    cur.execute(
                        """
                        UPDATE public.users
                        SET lifetime_actual_spent_idr = GREATEST(0, lifetime_actual_spent_idr - %s),
                            updated_at = %s
                        WHERE id = %s
                        """,
                        (reversal.deduct_actual_idr, now, participant["user_id"]),
                    )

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
            cur.execute("SELECT * FROM public.tenant_events WHERE id = %s", (tx["tenant_event_id"],))
            booth = attach_total_buyers_one(cur, cur.fetchone())

    tx_out = TransactionOut.model_validate(reissued)
    notice = {
        "transaction_id": str(tx["id"]),
        "tenant_event_id": str(tx["tenant_event_id"]),
        "order_id": str(tx["id"]),
        "booth_id": str(tx["tenant_event_id"]),
    }
    commit_and_publish(conn, tx["event_id"], [("order.claim_revoked", notice)])
    return RevokeClaimResponse(
        transaction=tx_out,
        tenant_event=TenantEventOut.model_validate(booth),
        claim_token=claim_token,
        claim_expires_at=tx_out.claim_expires_at or "",
        participant=EventParticipantOut.model_validate(updated_participant) if updated_participant else None,
        reversed_stamp_id=reversed_stamp_id,
    )
