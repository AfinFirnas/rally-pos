"""Walk-up Claim Receipts: the visitor's claim and the booth's revoke."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection

from ... import limits, rate_limit
from ...database import get_db
from ...identity.dependencies import get_current_user, require_booth_or_cashier
from ...live_events import commit_and_publish
from ...schemas import ClaimOrderRequest, ClaimOrderResponse, RevokeClaimResponse
from ..cashier_view import sale_for_viewer
from ..claims import claim_walk_up_sale, parse_order_id, revoke_walk_up_claim, verify_claimant_ticket

router = APIRouter(prefix="/api/orders", tags=["orders"])


@router.post("/claim", response_model=ClaimOrderResponse)
def claim_order(
    payload: ClaimOrderRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ClaimOrderResponse:
    """Bind an unclaimed walk-up sale to the caller's pass for that event.

    404 unknown token · 409 claimed by someone else · 410 expired or voided ·
    428 ticket-only event and the caller has no pass yet (the token is NOT
    consumed: check in, then retry while it is still valid). At an open event
    the claim creates the pass (joined_event = true). Re-opening a receipt you
    already claimed returns it again with newly_claimed = false.

    Phase 12: on a ticket-only event that verifies tickets, the caller's external ticket
    is looked up first: 403 if it is rejected, 503 if the provider is down
    (strict policy). Neither consumes the token.
    """
    rate_limit.take(conn, limits.CLAIM_USER.key(current_user["id"]))
    token = payload.claim_token.strip()
    ticket_verification = verify_claimant_ticket(conn, token=token, user_id=str(current_user["id"]))

    with conn.transaction():
        with conn.cursor() as cur:
            response, notices = claim_walk_up_sale(cur, token=token, current_user=current_user)
    if not response.newly_claimed:
        return response

    response.ticket_verification = ticket_verification
    commit_and_publish(conn, response.event_id, notices)
    return response


@router.post("/{order_id}/revoke-claim", response_model=RevokeClaimResponse)
def revoke_claim(
    order_id: str,
    current_user: dict[str, Any] = Depends(require_booth_or_cashier),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> RevokeClaimResponse:
    """Undo a walk-up claim (e.g. a bystander scanned the QR) and re-issue it.

    Reverses exactly what the claim credited: the visitor's Dual-IDR balances
    and lifetime spend, and the booth stamp unless another completed sale of
    theirs at this booth still meets the stamp minimum. The order becomes an
    unclaimed walk-up sale again with a fresh 15-minute token. Also re-issues an
    expired, never-claimed token. Booth owner or organizer only.
    """
    order_uuid = parse_order_id(order_id)
    with conn.transaction():
        with conn.cursor() as cur:
            response, tx = revoke_walk_up_claim(cur, order_id=order_uuid, current_user=current_user)

    notice = {
        "transaction_id": str(tx["id"]),
        "tenant_event_id": str(tx["tenant_event_id"]),
        "order_id": str(tx["id"]),
        "booth_id": str(tx["tenant_event_id"]),
    }
    commit_and_publish(conn, tx["event_id"], [("order.claim_revoked", notice)])
    return sale_for_viewer(response, current_user)
