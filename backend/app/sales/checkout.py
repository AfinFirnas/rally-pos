"""POS checkout: one sale, priced and credited on the server.

Three kinds of request reach process_checkout:
    replay     the client_tx_id already exists (offline queue retry): return it as it is
    walk-up    no visitor QR: book the sale on the booth and hand out a Claim Receipt token
    visitor    a scanned pass or User QR: Dual-IDR credit, streak, Hidden Bounty
               and booth stamp now. At an open event the first sale creates the pass.

Lock order (shared with void, claim and revoke): booth row -> visitor pass.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor, DataError, errors as pg_errors

from .. import limits, rate_limit
from ..config import settings
from ..digital.entitlements import grant_for_sale, unlocked_by_sale
from ..events.attendance import enroll_visitor, find_pass, is_open_event, ticket_needed
from ..events.repo import fetch_event, require_event
from ..events.ticket_verification import verify_participant_pass
from ..events.visibility import participant_for_booth
from ..identity.roles import is_organizer
from ..schemas import (
    EventParticipantOut,
    PosCheckoutRequest,
    PosCheckoutResponse,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TransactionOut,
    UnlockedAlbumOut,
)
from ..services.ticketing import TICKET_NOT_LINKED_MESSAGE, load_enabled_config, raise_for_outcome
from ..services.standings_service import sync_transaction_standings
from ..services.ticketing.service import recent_allowed_scan
from . import sales_repo
from .booths_repo import attach_total_buyers_one, fetch_booth_with_owner, strip_owner_columns
from .line_items import attach_transaction_items_one, insert_transaction_items, price_checkout_lines
from .rules import calculate_dual_idr_checkout, validate_anti_fraud_and_cooldown
from .stock import deduct_stock, fetch_items, transaction_item_ids
from .walkup import claim_expiry, migration_006_missing, new_claim_token

Row = dict[str, Any]
Notices = list[tuple[str, dict[str, Any]]]

CLIENT_TX_ID_REUSED_MESSAGE = "client_tx_id was already used for a sale at a different booth."
BOOTH_NOT_IN_EVENT_MESSAGE = "Booth not found for this event."
NOT_BOOTH_OWNER_MESSAGE = "You do not own this booth terminal."
EVENT_NOT_ACTIVE_MESSAGE = "Event is not active."
DEFAULT_COOLDOWN_MESSAGE = "COOLDOWN_ACTIVE: Duplicate scan cooldown active."

# A POS pass scan (GET /api/events/{id}/participants/lookup) that let the
# visitor through covers the checkout that follows it for this long; after
# that, checkout performs its own fresh lookup.
PASS_SCAN_WINDOW = timedelta(minutes=10)


def visitor_qr_not_registered(normalized_qr: str) -> str:
    return f'Visitor QR "{normalized_qr}" is not registered in this event.'


def normalize_qr(raw: str | None) -> str:
    return (raw or "").strip().upper()


def stock_out(rows: list[Row]) -> list[TenantItemOut]:
    return [TenantItemOut.model_validate(r) for r in rows]


def unlocked_albums_out(rows: list[Row]) -> list[UnlockedAlbumOut]:
    return [UnlockedAlbumOut(album_id=str(r["id"]), title=str(r["title"])) for r in rows]


def sale_notice(transaction_id: Any, booth_id: Any) -> dict[str, Any]:
    return {"transaction_id": str(transaction_id), "tenant_event_id": str(booth_id)}


# ----------------------------------------------------------------------------
# Ticket check before the sale (Phase 12)
# ----------------------------------------------------------------------------
def verify_checkout_visitor(conn: Connection[Row], payload: PosCheckoutRequest, current_user: Row) -> None:
    """Server-side ticket check for a sale attached to a visitor.

    Runs before the checkout transaction (no row locks are held during the
    upstream call). Replays of an existing client_tx_id, walk-up sales, open
    events (a ticket is optional there), events without verification and booths
    the caller may not sell at are untouched: the sale itself reports those.
    """
    normalized_qr = normalize_qr(payload.buyer_qr_code)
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
                booth_row = fetch_booth_with_owner(cur, payload.tenant_event_id)
                if (
                    not booth_row
                    or str(booth_row["event_id"]) != str(uuid.UUID(payload.event_id))
                    or not _may_sell_at(booth_row, current_user)
                ):
                    return
                event = fetch_event(cur, payload.event_id)
                if not event or is_open_event(event):
                    return
                participant, _user = find_pass(cur, event_id=payload.event_id, code=normalized_qr)
    except (DataError, ValueError):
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
    rate_limit.take(conn, limits.PASS_LOOKUP.key(current_user["id"]))
    _verification, outcome = verify_participant_pass(
        participant, event_id=event_id, trigger_source="pos_pass_scan", config=config
    )
    if outcome is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=TICKET_NOT_LINKED_MESSAGE)
    raise_for_outcome(outcome)


# ----------------------------------------------------------------------------
# The sale
# ----------------------------------------------------------------------------
def process_checkout(
    cur: Cursor[Row], payload: PosCheckoutRequest, current_user: Row
) -> tuple[PosCheckoutResponse, Notices]:
    """Create one sale inside the caller's transaction. Returns (response, live notices)."""
    normalized_qr = normalize_qr(payload.buyer_qr_code)

    # The booth lock also serializes concurrent requests that share a client_tx_id.
    event = require_event(cur, payload.event_id)
    booth_row = _lock_own_booth(cur, payload.tenant_event_id, event, current_user)
    owner_user_id = str(booth_row["owner_user_id"])
    booth = strip_owner_columns(booth_row)

    cur.execute("SELECT * FROM public.transactions WHERE client_tx_id = %s LIMIT 1", (payload.client_tx_id,))
    existing_tx = cur.fetchone()
    if existing_tx:
        if str(existing_tx["tenant_event_id"]) != str(booth["id"]):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=CLIENT_TX_ID_REUSED_MESSAGE)
        return _replay_existing_transaction(cur, existing_tx, event, current_user), []

    if event["status"] != "active":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=EVENT_NOT_ACTIVE_MESSAGE)

    if not normalized_qr:
        return _process_walk_up_sale(cur, payload=payload, event=event, booth=booth, owner_user_id=owner_user_id)

    participant = _lock_visitor_pass(cur, event, normalized_qr)
    return _process_visitor_sale(
        cur,
        payload=payload,
        event=event,
        booth=booth,
        owner_user_id=owner_user_id,
        participant=participant,
        current_user=current_user,
    )


def _lock_visitor_pass(cur: Cursor[Row], event: Row, normalized_qr: str) -> Row:
    """The scanned visitor's pass, locked FOR UPDATE: serializes their checkouts."""
    participant, user = find_pass(cur, event_id=event["id"], code=normalized_qr, for_update=True)
    if participant:
        return participant
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=visitor_qr_not_registered(normalized_qr))
    if not is_open_event(event):
        raise ticket_needed(event)
    return enroll_visitor(cur, event_id=event["id"], user_id=user["id"], now=datetime.now(timezone.utc))


def _may_sell_at(booth_row: Row, current_user: Row) -> bool:
    return is_organizer(current_user) or str(booth_row["owner_user_id"]) == str(current_user["id"])


def _lock_own_booth(cur: Cursor[Row], booth_id: str, event: Row, current_user: Row) -> Row:
    booth_row = fetch_booth_with_owner(cur, booth_id, for_update=True)
    if not booth_row or str(booth_row["event_id"]) != str(event["id"]):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BOOTH_NOT_IN_EVENT_MESSAGE)
    if not _may_sell_at(booth_row, current_user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_BOOTH_OWNER_MESSAGE)
    return booth_row


def _replay_existing_transaction(
    cur: Cursor[Row], existing_tx: Row, event: Row, current_user: Row
) -> PosCheckoutResponse:
    has_visitor = existing_tx.get("participant_id") is not None
    participant = sales_repo.fetch_participant(cur, existing_tx["participant_id"]) if has_visitor else None
    cur.execute("SELECT * FROM public.tenant_events WHERE id = %s", (existing_tx["tenant_event_id"],))
    booth = cur.fetchone()
    if not booth or (has_visitor and not participant):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Participant or booth record not found for existing transaction.",
        )
    tx_out = TransactionOut.model_validate(attach_transaction_items_one(cur, existing_tx))
    # Only the booth that made the sale gets here, so an unclaimed walk-up
    # replay may hand its current claim token back to the same POS.
    unclaimed = participant is None and existing_tx.get("claim_token") is not None
    points: dict[str, int] = {}
    if participant:
        points = sales_repo.participant_points(cur, event=event, participant_id=participant["id"])
        participant = participant_for_booth(cur, sales_repo.with_points(participant, points), current_user)
    return PosCheckoutResponse(
        transaction=tx_out,
        participant=EventParticipantOut.model_validate(participant) if participant else None,
        points_awarded=points.get(str(existing_tx["id"]), 0),
        tenant_event=TenantEventOut.model_validate(attach_total_buyers_one(cur, booth)),
        unlocked_stamp=None,
        hidden_bounty_triggered=bool(existing_tx["hit_hidden_bounty"]),
        hidden_bounty_bonus_idr=int(existing_tx["hidden_bounty_bonus_idr"]),
        claim_token=existing_tx["claim_token"] if unclaimed else None,
        claim_expires_at=tx_out.claim_expires_at if unclaimed else None,
        # A replay never touches stock again; it only reports the current counts.
        stock_items=stock_out(fetch_items(cur, transaction_item_ids(cur, existing_tx["id"]))),
        unlocked_albums=unlocked_albums_out(unlocked_by_sale(cur, existing_tx["id"])),
    )


def _process_walk_up_sale(
    cur: Cursor[Row], *, payload: PosCheckoutRequest, event: Row, booth: Row, owner_user_id: str
) -> tuple[PosCheckoutResponse, Notices]:
    """A sale without a visitor: book it on the booth now, credit a visitor on claim.

    Same server-side pricing and terminal anti-fraud flags as a direct sale.
    Leaderboard IDR, multipliers, Hidden Bounty and the booth stamp belong to
    a visitor, so POST /api/orders/claim applies them. The same goes for the
    photo packs on the receipt: they unlock for whoever claims it.
    """
    priced_lines, order_total_idr = price_checkout_lines(
        cur, brand_id=str(booth["tenant_id"]), lines=payload.items, keypad_amount_idr=payload.actual_amount_idr
    )
    recent_booth_txs = sales_repo.recent_booth_transactions(cur, event_id=event["id"], booth_id=booth["id"])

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

    updated_booth = sales_repo.add_booth_sale(cur, booth["id"], amount_idr=order_total_idr, new_stamps=0, now=now)
    sales_repo.add_seller_lifetime_sales(cur, owner_user_id, order_total_idr, now)

    tx_out = TransactionOut.model_validate(new_tx)
    response = PosCheckoutResponse(
        transaction=tx_out,
        participant=None,
        tenant_event=TenantEventOut.model_validate(attach_total_buyers_one(cur, updated_booth)),
        unlocked_stamp=None,
        hidden_bounty_triggered=False,
        hidden_bounty_bonus_idr=0,
        claim_token=claim_token,
        claim_expires_at=tx_out.claim_expires_at,
        stock_items=stock_out(stock_rows),
    )
    return response, [("order.created", sale_notice(tx_id, booth["id"]))]


def _process_visitor_sale(
    cur: Cursor[Row],
    *,
    payload: PosCheckoutRequest,
    event: Row,
    booth: Row,
    owner_user_id: str,
    participant: Row,
    current_user: Row,
) -> tuple[PosCheckoutResponse, Notices]:
    # Catalog prices come from tenant_items, never the client.
    priced_lines, order_total_idr = price_checkout_lines(
        cur, brand_id=str(booth["tenant_id"]), lines=payload.items, keypad_amount_idr=payload.actual_amount_idr
    )
    recent_participant_txs = sales_repo.participant_transactions(
        cur, event_id=event["id"], participant_id=participant["id"], limit=100
    )
    recent_booth_txs = sales_repo.recent_booth_transactions(cur, event_id=event["id"], booth_id=booth["id"])
    existing_booth_stamp = (
        sales_repo.find_booth_stamp(cur, event_id=event["id"], participant_id=participant["id"], booth_id=booth["id"])
        is not None
    )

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
            detail=calc.block_reason or DEFAULT_COOLDOWN_MESSAGE,
        )

    # Phase 13: take tracked stock atomically (UPDATE ... WHERE stock_qty >= qty).
    # Any line that does not fit raises 409 and rolls back the whole sale.
    stock_rows = deduct_stock(cur, priced_lines)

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
        unlocked_stamp = sales_repo.insert_booth_stamp(
            cur, event_id=event["id"], participant_id=participant["id"], booth_id=booth["id"], now=now
        )

    updated_booth = sales_repo.add_booth_sale(
        cur,
        booth["id"],
        amount_idr=calc.actual_amount_idr,
        new_stamps=1 if unlocked_stamp is not None else 0,
        now=now,
    )
    unlocked_albums = grant_for_sale(cur, transaction=new_tx, user_id=participant["user_id"], now=now)
    sales_repo.add_visitor_lifetime_spend(cur, participant["user_id"], calc.actual_amount_idr, now)
    sales_repo.add_seller_lifetime_sales(cur, owner_user_id, calc.actual_amount_idr, now)
    points = sync_transaction_standings(cur, brand_id=booth["tenant_id"], participant=updated_participant)
    seen_participant = participant_for_booth(cur, sales_repo.with_points(updated_participant, points), current_user)

    response = PosCheckoutResponse(
        transaction=TransactionOut.model_validate(new_tx),
        participant=EventParticipantOut.model_validate(seen_participant),
        points_awarded=points.get(tx_id, 0),
        tenant_event=TenantEventOut.model_validate(attach_total_buyers_one(cur, updated_booth)),
        unlocked_stamp=StampOut.model_validate(unlocked_stamp) if unlocked_stamp else None,
        hidden_bounty_triggered=calc.hidden_bounty_triggered,
        hidden_bounty_bonus_idr=calc.hidden_bounty_bonus_idr,
        stock_items=stock_out(stock_rows),
        unlocked_albums=unlocked_albums_out(unlocked_albums),
    )
    notice = sale_notice(tx_id, booth["id"])
    notices: Notices = [("order.created", notice)]
    if calc.hidden_bounty_triggered:
        notices.append(("bounty.triggered", notice))
    return response, notices
