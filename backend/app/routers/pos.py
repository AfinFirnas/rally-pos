from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, status
from fastapi.responses import JSONResponse
from psycopg import Connection, Cursor, DataError, errors as pg_errors

from ..config import settings
from ..database import get_db
from ..item_stock import deduct_stock, fetch_items, restore_stock, transaction_item_ids
from ..idempotency import (
    IDEMPOTENCY_HEADER,
    KeyClaim,
    claim_idempotency_key,
    maybe_purge_expired_keys,
    normalize_idempotency_key,
    request_fingerprint,
    store_idempotent_response,
)
from ..ledger import calculate_dual_idr_checkout, evaluate_void_reversal, validate_anti_fraud_and_cooldown
from ..live_events import commit_and_publish
from ..roles import is_organizer
from ..schemas import (
    EventParticipantOut,
    PosCheckoutRequest,
    PosCheckoutResponse,
    PosReverseRequest,
    PosReverseResponse,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TransactionOut,
)
from ..security import require_booth
from ..services.ticketing import TICKET_NOT_LINKED_MESSAGE, load_enabled_config, raise_for_outcome
from ..services.ticketing.service import recent_allowed_scan
from .ticketing import verify_participant_pass
from ..tenant_stats import (
    attach_total_buyers_one,
    attach_transaction_items_one,
    fetch_booth_with_owner,
    insert_transaction_items,
    price_checkout_lines,
    strip_owner_columns,
)
from ..void_guard import (
    INVALID_VOID_PIN_MESSAGE,
    void_pin_limiter,
    void_pin_locked_message,
    void_pin_matches,
)
from ..walkup import claim_expiry, migration_006_missing, new_claim_token

router = APIRouter(prefix="/api/pos", tags=["pos"])

CLIENT_TX_ID_REUSED_MESSAGE = "client_tx_id was already used for a sale at a different booth."

Notices = list[tuple[str, dict[str, Any]]]


def _stock_out(rows: list[dict[str, Any]]) -> list[TenantItemOut]:
    return [TenantItemOut.model_validate(r) for r in rows]


def visitor_qr_not_registered(normalized_qr: str) -> str:
    return f'Visitor QR "{normalized_qr}" is not registered in this event.'


def _replay_existing_transaction(
    cur: Cursor[dict[str, Any]], existing_tx: dict[str, Any]
) -> PosCheckoutResponse:
    participant = None
    if existing_tx.get("participant_id") is not None:
        cur.execute(
            "SELECT * FROM public.event_participants WHERE id = %s",
            (existing_tx["participant_id"],),
        )
        participant = cur.fetchone()
    cur.execute(
        "SELECT * FROM public.tenant_events WHERE id = %s",
        (existing_tx["tenant_event_id"],),
    )
    booth = cur.fetchone()
    if not booth or (existing_tx.get("participant_id") is not None and not participant):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Participant or booth record not found for existing transaction.",
        )
    tx_out = TransactionOut.model_validate(attach_transaction_items_one(cur, existing_tx))
    # Only the booth that made the sale gets here, so an unclaimed walk-up
    # replay may hand its current claim token back to the same POS.
    unclaimed = participant is None and existing_tx.get("claim_token") is not None
    return PosCheckoutResponse(
        transaction=tx_out,
        participant=EventParticipantOut.model_validate(participant) if participant else None,
        tenant_event=TenantEventOut.model_validate(attach_total_buyers_one(cur, booth)),
        unlocked_stamp=None,
        hidden_bounty_triggered=bool(existing_tx["hit_hidden_bounty"]),
        hidden_bounty_bonus_idr=int(existing_tx["hidden_bounty_bonus_idr"]),
        claim_token=existing_tx["claim_token"] if unclaimed else None,
        claim_expires_at=tx_out.claim_expires_at if unclaimed else None,
        # A replay never touches stock again; it only reports the current counts.
        stock_items=_stock_out(fetch_items(cur, transaction_item_ids(cur, existing_tx["id"]))),
    )


def _process_walk_up_checkout(
    cur: Cursor[dict[str, Any]],
    *,
    payload: PosCheckoutRequest,
    event: dict[str, Any],
    booth: dict[str, Any],
    owner_user_id: str,
) -> tuple[PosCheckoutResponse, Notices]:
    """A sale without a visitor: book it on the booth now, credit a visitor on claim.

    Same server-side pricing and terminal anti-fraud flags as a direct sale.
    Leaderboard IDR, multipliers, Hidden Bounty and the booth stamp belong to
    a visitor, so POST /api/orders/claim applies them.
    """
    priced_lines, order_total_idr = price_checkout_lines(
        cur,
        brand_id=str(booth["tenant_id"]),
        lines=payload.items,
        keypad_amount_idr=payload.actual_amount_idr,
    )
    cur.execute(
        """
        SELECT * FROM public.transactions
        WHERE event_id = %s AND tenant_event_id = %s
        ORDER BY created_at DESC
        LIMIT 50
        """,
        (event["id"], booth["id"]),
    )
    recent_booth_txs = cur.fetchall()

    now = datetime.now(timezone.utc)
    fraud = validate_anti_fraud_and_cooldown(
        tenant_event_id=str(booth["id"]),
        actual_amount_idr=order_total_idr,
        recent_participant_txs=[],
        recent_tenant_txs=recent_booth_txs,
        now=now,
        cooldown_seconds=0,
    )

    # Phase 13: take tracked stock in this same transaction (409 + full
    # rollback when any line does not fit).
    stock_rows = deduct_stock(cur, priced_lines)

    tx_id = str(uuid.uuid4())
    claim_token = new_claim_token()
    try:
        cur.execute(
            """
            INSERT INTO public.transactions (
                id, client_tx_id, event_id, participant_id, tenant_event_id,
                actual_amount_idr, leaderboard_amount_idr, multiplier_applied,
                hit_hidden_bounty, hidden_bounty_bonus_idr, status,
                is_flagged, flag_reason, voided_at, voided_by_user_id,
                claim_token, claim_expires_at, claimed_at, created_at
            )
            VALUES (%s, %s, %s, NULL, %s, %s, %s, 1.00, FALSE, 0, 'completed',
                    %s, %s, NULL, NULL, %s, %s, NULL, %s)
            RETURNING *
            """,
            (
                tx_id,
                payload.client_tx_id,
                event["id"],
                booth["id"],
                order_total_idr,
                order_total_idr,
                fraud.is_flagged,
                fraud.flag_description,
                claim_token,
                claim_expiry(now),
                now,
            ),
        )
    except (pg_errors.UndefinedColumn, pg_errors.NotNullViolation) as exc:
        raise migration_006_missing() from exc
    new_tx = cur.fetchone()
    line_items = insert_transaction_items(cur, transaction_id=tx_id, lines=priced_lines, created_at=now)
    new_tx = {**new_tx, "items": line_items}

    cur.execute(
        """
        UPDATE public.tenant_events
        SET event_sales_idr = event_sales_idr + %s,
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (order_total_idr, now, booth["id"]),
    )
    updated_booth = attach_total_buyers_one(cur, cur.fetchone())
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_sales_idr = lifetime_sales_idr + %s,
            updated_at = %s
        WHERE id = %s
        """,
        (order_total_idr, now, owner_user_id),
    )

    tx_out = TransactionOut.model_validate(new_tx)
    response = PosCheckoutResponse(
        transaction=tx_out,
        participant=None,
        tenant_event=TenantEventOut.model_validate(updated_booth),
        unlocked_stamp=None,
        hidden_bounty_triggered=False,
        hidden_bounty_bonus_idr=0,
        claim_token=claim_token,
        claim_expires_at=tx_out.claim_expires_at,
        stock_items=_stock_out(stock_rows),
    )
    notice = {"transaction_id": tx_id, "tenant_event_id": str(booth["id"])}
    return response, [("order.created", notice)]


def _process_checkout(
    cur: Cursor[dict[str, Any]],
    payload: PosCheckoutRequest,
    current_user: dict[str, Any],
) -> tuple[PosCheckoutResponse, Notices]:
    """Create one sale inside the caller's transaction. Returns (response, live notices)."""
    normalized_qr = (payload.buyer_qr_code or "").strip().upper()

    # 1. Event + booth (row-locked, ownership-checked). The booth lock also
    #    serializes concurrent requests that share a client_tx_id.
    cur.execute("SELECT * FROM public.events WHERE id = %s", (payload.event_id,))
    event = cur.fetchone()
    if not event:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

    booth_row = fetch_booth_with_owner(cur, payload.tenant_event_id, for_update=True)
    if not booth_row or str(booth_row["event_id"]) != str(event["id"]):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Booth not found for this event.",
        )
    owner_user_id = str(booth_row["owner_user_id"])
    booth = strip_owner_columns(booth_row)
    if not is_organizer(current_user) and owner_user_id != str(current_user["id"]):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not own this booth terminal.",
        )

    # 2. Offline-queue replay by client_tx_id / transaction_uuid
    cur.execute(
        "SELECT * FROM public.transactions WHERE client_tx_id = %s LIMIT 1",
        (payload.client_tx_id,),
    )
    existing_tx = cur.fetchone()
    if existing_tx:
        if str(existing_tx["tenant_event_id"]) != str(booth["id"]):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=CLIENT_TX_ID_REUSED_MESSAGE)
        return _replay_existing_transaction(cur, existing_tx), []

    if event["status"] != "active":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Event is not active.",
        )

    # No visitor scanned or selected: walk-up sale with a Claim Receipt QR.
    if not normalized_qr:
        return _process_walk_up_checkout(
            cur, payload=payload, event=event, booth=booth, owner_user_id=owner_user_id
        )

    # 3. Visitor pass (locked FOR UPDATE: serializes this visitor's checkouts)
    cur.execute(
        """
        SELECT * FROM public.event_participants
        WHERE event_id = %s AND UPPER(qr_code) = %s
        FOR UPDATE
        """,
        (payload.event_id, normalized_qr),
    )
    participant = cur.fetchone()
    if not participant:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=visitor_qr_not_registered(normalized_qr),
        )

    # 4. Server-side pricing: catalog prices come from tenant_items, never the client.
    priced_lines, order_total_idr = price_checkout_lines(
        cur,
        brand_id=str(booth["tenant_id"]),
        lines=payload.items,
        keypad_amount_idr=payload.actual_amount_idr,
    )

    # 5. Recent transactions & existing booth stamp for Dual-IDR + cooldown
    cur.execute(
        """
        SELECT * FROM public.transactions
        WHERE event_id = %s AND participant_id = %s
        ORDER BY created_at DESC
        LIMIT 100
        """,
        (event["id"], participant["id"]),
    )
    recent_participant_txs = cur.fetchall()

    cur.execute(
        """
        SELECT * FROM public.transactions
        WHERE event_id = %s AND tenant_event_id = %s
        ORDER BY created_at DESC
        LIMIT 50
        """,
        (event["id"], booth["id"]),
    )
    recent_booth_txs = cur.fetchall()

    cur.execute(
        """
        SELECT id FROM public.stamps
        WHERE event_id = %s
          AND participant_id = %s
          AND tenant_event_id = %s
          AND stamp_type = 'booth'
        LIMIT 1
        """,
        (event["id"], participant["id"], booth["id"]),
    )
    existing_booth_stamp = cur.fetchone() is not None

    now = datetime.now(timezone.utc)
    calc = calculate_dual_idr_checkout(
        actual_amount_idr=order_total_idr,
        event=event,
        participant=participant,
        tenant=booth,
        recent_participant_txs=recent_participant_txs,
        recent_tenant_txs=recent_booth_txs,
        existing_booth_stamp=existing_booth_stamp,
        now=now,
        cooldown_seconds=settings.pos_cooldown_seconds,
    )

    if not calc.allowed:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=calc.block_reason or "COOLDOWN_ACTIVE: Duplicate scan cooldown active.",
        )

    # 6. Phase 13: take tracked stock atomically (UPDATE ... WHERE stock_qty >= qty).
    #    Any line that does not fit raises 409 and rolls back the whole sale.
    stock_rows = deduct_stock(cur, priced_lines)

    # 7. Atomic ledger insert: transaction + its keranjang line items + rollups
    tx_id = str(uuid.uuid4())
    cur.execute(
        """
        INSERT INTO public.transactions (
            id, client_tx_id, event_id, participant_id, tenant_event_id,
            actual_amount_idr, leaderboard_amount_idr, multiplier_applied,
            hit_hidden_bounty, hidden_bounty_bonus_idr, status,
            is_flagged, flag_reason, voided_at, voided_by_user_id, created_at
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'completed', %s, %s, NULL, NULL, %s)
        RETURNING *
        """,
        (
            tx_id,
            payload.client_tx_id,
            event["id"],
            participant["id"],
            booth["id"],
            calc.actual_amount_idr,
            calc.leaderboard_amount_idr,
            calc.multiplier_applied,
            calc.hidden_bounty_triggered,
            calc.hidden_bounty_bonus_idr,
            calc.cooldown.is_flagged,
            calc.cooldown.flag_description,
            now,
        ),
    )
    new_tx = cur.fetchone()
    line_items = insert_transaction_items(cur, transaction_id=tx_id, lines=priced_lines, created_at=now)
    new_tx = {**new_tx, "items": line_items}

    cur.execute(
        """
        UPDATE public.event_participants
        SET actual_spent_idr = %s,
            leaderboard_idr = %s,
            streak_expires_at = %s,
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (
            calc.new_participant_actual_spent_idr,
            calc.new_participant_leaderboard_idr,
            calc.new_streak_expires_at,
            now,
            participant["id"],
        ),
    )
    updated_participant = cur.fetchone()

    unlocked_stamp = None
    if calc.should_unlock_booth_stamp:
        # uq_stamps_booth_per_participant makes a duplicate stamp impossible even
        # if two checkouts race; the loser simply gets no row back.
        cur.execute(
            """
            INSERT INTO public.stamps (id, event_id, participant_id, tenant_event_id, stamp_type, unlocked_at)
            VALUES (%s, %s, %s, %s, 'booth', %s)
            ON CONFLICT (participant_id, tenant_event_id)
                WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
                DO NOTHING
            RETURNING *
            """,
            (str(uuid.uuid4()), event["id"], participant["id"], booth["id"], now),
        )
        unlocked_stamp = cur.fetchone()

    cur.execute(
        """
        UPDATE public.tenant_events
        SET event_sales_idr = event_sales_idr + %s,
            unique_stamps_count = unique_stamps_count + %s,
            updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (
            calc.actual_amount_idr,
            1 if unlocked_stamp is not None else 0,
            now,
            booth["id"],
        ),
    )
    updated_booth = attach_total_buyers_one(cur, cur.fetchone())

    cur.execute(
        """
        UPDATE public.users
        SET lifetime_actual_spent_idr = lifetime_actual_spent_idr + %s,
            updated_at = %s
        WHERE id = %s
        """,
        (calc.actual_amount_idr, now, participant["user_id"]),
    )
    cur.execute(
        """
        UPDATE public.users
        SET lifetime_sales_idr = lifetime_sales_idr + %s,
            updated_at = %s
        WHERE id = %s
        """,
        (calc.actual_amount_idr, now, owner_user_id),
    )

    response = PosCheckoutResponse(
        transaction=TransactionOut.model_validate(new_tx),
        participant=EventParticipantOut.model_validate(updated_participant),
        tenant_event=TenantEventOut.model_validate(updated_booth),
        unlocked_stamp=StampOut.model_validate(unlocked_stamp) if unlocked_stamp else None,
        hidden_bounty_triggered=calc.hidden_bounty_triggered,
        hidden_bounty_bonus_idr=calc.hidden_bounty_bonus_idr,
        stock_items=_stock_out(stock_rows),
    )
    notice = {"transaction_id": tx_id, "tenant_event_id": str(booth["id"])}
    notices: Notices = [("order.created", notice)]
    if calc.hidden_bounty_triggered:
        notices.append(("bounty.triggered", notice))
    return response, notices


# A POS pass scan (GET /api/events/{id}/participants/lookup) that let the
# visitor through covers the checkout that follows it for this long; after
# that, checkout performs its own fresh lookup.
PASS_SCAN_WINDOW = timedelta(minutes=10)


def _verify_checkout_visitor(conn: Connection[dict[str, Any]], payload: PosCheckoutRequest) -> None:
    """Phase 12: server-side ticket check for a sale attached to a visitor.

    Runs before the checkout transaction (no row locks are held during the
    upstream call). Replays of an existing client_tx_id, walk-up sales and
    events without verification are untouched.
    """
    normalized_qr = (payload.buyer_qr_code or "").strip().upper()
    if not normalized_qr:
        return
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT 1 FROM public.transactions WHERE client_tx_id = %s LIMIT 1",
                    (payload.client_tx_id,),
                )
                if cur.fetchone():
                    return
                cur.execute(
                    """
                    SELECT * FROM public.event_participants
                    WHERE event_id = %s AND UPPER(qr_code) = %s
                    """,
                    (payload.event_id, normalized_qr),
                )
                participant = cur.fetchone()
    except DataError:
        return  # malformed ids: the checkout path reports them
    if not participant:
        return
    event_id = str(participant["event_id"])
    config = load_enabled_config(event_id, conn)
    if config is None:
        return
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                if recent_allowed_scan(cur, participant_id=str(participant["id"]), within=PASS_SCAN_WINDOW):
                    return
    except pg_errors.UndefinedTable:
        pass
    _verification, outcome = verify_participant_pass(
        participant, event_id=event_id, trigger_source="pos_pass_scan", config=config
    )
    if outcome is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=TICKET_NOT_LINKED_MESSAGE)
    raise_for_outcome(outcome)


@router.post("/checkout", response_model=PosCheckoutResponse)
def pos_checkout(
    payload: PosCheckoutRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
    idempotency_key: Annotated[str | None, Header(alias=IDEMPOTENCY_HEADER)] = None,
) -> Any:
    """Create a POS sale.

    `Idempotency-Key` (optional): the first request with a key creates the sale
    and stores its response in the same transaction; a retry with the same key
    and body replays that exact response (no second order, no second stamp);
    the same key with a different body is 409. Failed requests store nothing,
    so they can be retried with the same key.
    """
    key = normalize_idempotency_key(idempotency_key)
    user_id = str(current_user["id"])
    request_hash = request_fingerprint(payload) if key else ""

    # Phase 12: a verified event re-checks the visitor's ticket (or trusts a
    # pass scan from the last few minutes) before any lock is taken.
    _verify_checkout_visitor(conn, payload)

    claim = KeyClaim()
    notices: Notices = []
    with conn.transaction():
        with conn.cursor() as cur:
            if key:
                claim = claim_idempotency_key(conn, cur, user_id=user_id, key=key, request_hash=request_hash)
            if claim.replay is None:
                response, notices = _process_checkout(cur, payload, current_user)
                if claim.tracked:
                    store_idempotent_response(
                        cur,
                        user_id=user_id,
                        key=key,
                        status_code=status.HTTP_200_OK,
                        body=response.model_dump(mode="json", by_alias=True),
                    )

    if claim.replay is not None:
        return JSONResponse(
            status_code=claim.replay.status_code,
            content=claim.replay.body,
            headers={"Idempotent-Replayed": "true"},
        )

    commit_and_publish(conn, payload.event_id, notices)
    if claim.tracked:
        maybe_purge_expired_keys(conn)
    return response


@router.post("/reverse", response_model=PosReverseResponse)
def pos_reverse(
    payload: PosReverseRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> PosReverseResponse:
    provided_pin = (payload.admin_void_pin or "").strip()
    is_admin = is_organizer(current_user)
    # Booth owners always need the PIN; organizers only when they type one.
    checks_pin = bool(provided_pin) or not is_admin
    limiter_key = str(current_user["id"])
    if checks_pin:
        retry_after = void_pin_limiter.retry_after(limiter_key)
        if retry_after is not None:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=void_pin_locked_message(retry_after),
                headers={"Retry-After": str(retry_after)},
            )

    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                "SELECT * FROM public.transactions WHERE id = %s FOR UPDATE",
                (payload.transaction_id,),
            )
            tx = cur.fetchone()
            if not tx:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Transaction not found.",
                )

            cur.execute("SELECT * FROM public.events WHERE id = %s", (tx["event_id"],))
            event = cur.fetchone()
            if not event:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")

            booth_row = fetch_booth_with_owner(cur, str(tx["tenant_event_id"]), for_update=True)
            if not booth_row:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth record not found.")
            owner_user_id = str(booth_row["owner_user_id"])

            is_booth_owner = owner_user_id == str(current_user["id"])
            if not is_admin and not is_booth_owner:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="You do not have permission to void this transaction.",
                )

            if checks_pin:
                if not void_pin_matches(provided_pin, event["admin_void_pin"]):
                    void_pin_limiter.record_failure(limiter_key)
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=INVALID_VOID_PIN_MESSAGE,
                    )
                void_pin_limiter.reset(limiter_key)

            # An unclaimed walk-up sale has no visitor: only booth totals move.
            participant = None
            participant_txs: list[dict[str, Any]] = []
            booth_stamp = None
            if tx.get("participant_id") is not None:
                cur.execute(
                    "SELECT * FROM public.event_participants WHERE id = %s FOR UPDATE",
                    (tx["participant_id"],),
                )
                participant = cur.fetchone()
                if not participant:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Participant record not found.",
                    )

                cur.execute(
                    """
                    SELECT * FROM public.transactions
                    WHERE event_id = %s AND participant_id = %s
                    """,
                    (tx["event_id"], tx["participant_id"]),
                )
                participant_txs = cur.fetchall()

                cur.execute(
                    """
                    SELECT * FROM public.stamps
                    WHERE event_id = %s
                      AND participant_id = %s
                      AND tenant_event_id = %s
                      AND stamp_type = 'booth'
                    LIMIT 1
                    """,
                    (tx["event_id"], tx["participant_id"], tx["tenant_event_id"]),
                )
                booth_stamp = cur.fetchone()

            reversal = evaluate_void_reversal(
                tx_to_void=tx,
                event_min_stamp_spend_idr=int(event["min_stamp_spend_idr"]),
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

            updated_participant = None
            if participant is not None:
                cur.execute(
                    """
                    UPDATE public.event_participants
                    SET actual_spent_idr = GREATEST(0, actual_spent_idr - %s),
                        leaderboard_idr = GREATEST(0, leaderboard_idr - %s),
                        updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (
                        reversal.deduct_actual_idr,
                        reversal.deduct_leaderboard_idr,
                        now,
                        participant["id"],
                    ),
                )
                updated_participant = cur.fetchone()

            reversed_stamp_id: str | None = None
            if reversal.should_reverse_booth_stamp and booth_stamp:
                cur.execute("DELETE FROM public.stamps WHERE id = %s", (booth_stamp["id"],))
                reversed_stamp_id = str(booth_stamp["id"])

            cur.execute(
                """
                UPDATE public.tenant_events
                SET event_sales_idr = GREATEST(0, event_sales_idr - %s),
                    unique_stamps_count = GREATEST(0, unique_stamps_count - %s),
                    updated_at = %s
                WHERE id = %s
                RETURNING *
                """,
                (
                    reversal.deduct_actual_idr,
                    1 if reversed_stamp_id else 0,
                    now,
                    booth_row["id"],
                ),
            )
            updated_booth = attach_total_buyers_one(cur, cur.fetchone())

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
            cur.execute(
                """
                UPDATE public.users
                SET lifetime_sales_idr = GREATEST(0, lifetime_sales_idr - %s),
                    updated_at = %s
                WHERE id = %s
                """,
                (reversal.deduct_actual_idr, now, owner_user_id),
            )

    commit_and_publish(
        conn,
        tx["event_id"],
        [("order.voided", {"transaction_id": str(tx["id"]), "tenant_event_id": str(tx["tenant_event_id"])})],
    )
    return PosReverseResponse(
        transaction=TransactionOut.model_validate(voided_tx),
        participant=EventParticipantOut.model_validate(updated_participant) if updated_participant else None,
        tenant_event=TenantEventOut.model_validate(updated_booth),
        reversed_stamp_id=reversed_stamp_id,
        deduct_actual_idr=reversal.deduct_actual_idr,
        deduct_leaderboard_idr=reversal.deduct_leaderboard_idr,
        stock_items=_stock_out(restored_stock),
    )
