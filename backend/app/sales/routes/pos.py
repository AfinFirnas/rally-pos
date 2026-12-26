"""POS terminal: checkout and void."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Header, status
from fastapi.responses import JSONResponse
from psycopg import Connection

from ...database import get_db
from ...identity.cashier import require_booth_in_scope, require_event_in_scope
from ...identity.dependencies import require_booth_or_cashier
from ...idempotency import (
    IDEMPOTENCY_HEADER,
    KeyClaim,
    claim_idempotency_key,
    maybe_purge_expired_keys,
    normalize_idempotency_key,
    request_fingerprint,
    store_idempotent_response,
)
from ...live_events import commit_and_publish
from ...schemas import PosCheckoutRequest, PosCheckoutResponse, PosReverseRequest, PosReverseResponse
from ..cashier_view import sale_body_for_viewer, sale_for_viewer
from ..checkout import Notices, process_checkout, sale_notice, verify_checkout_visitor
from ..void import PinCheck, reverse_sale

router = APIRouter(prefix="/api/pos", tags=["pos"])


@router.post("/checkout", response_model=PosCheckoutResponse)
def pos_checkout(
    payload: PosCheckoutRequest,
    current_user: dict[str, Any] = Depends(require_booth_or_cashier),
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
    require_event_in_scope(current_user, payload.event_id)
    require_booth_in_scope(current_user, payload.tenant_event_id)
    key = normalize_idempotency_key(idempotency_key)
    user_id = str(current_user["id"])
    request_hash = request_fingerprint(payload) if key else ""

    # Phase 12: a verified event re-checks the visitor's ticket (or trusts a
    # pass scan from the last few minutes) before any lock is taken.
    verify_checkout_visitor(conn, payload, current_user)

    claim = KeyClaim()
    notices: Notices = []
    with conn.transaction():
        with conn.cursor() as cur:
            if key:
                claim = claim_idempotency_key(conn, cur, user_id=user_id, key=key, request_hash=request_hash)
            if claim.replay is None:
                response, notices = process_checkout(cur, payload, current_user)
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
            content=sale_body_for_viewer(claim.replay.body, current_user),
            headers={"Idempotent-Replayed": "true"},
        )

    commit_and_publish(conn, payload.event_id, notices)
    if claim.tracked:
        maybe_purge_expired_keys(conn)
    return sale_for_viewer(response, current_user)


@router.post("/reverse", response_model=PosReverseResponse)
def pos_reverse(
    payload: PosReverseRequest,
    current_user: dict[str, Any] = Depends(require_booth_or_cashier),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> PosReverseResponse:
    pin = PinCheck.for_request(payload.admin_void_pin, current_user)
    with pin.limit_guesses(conn), conn.transaction():
        with conn.cursor() as cur:
            response, tx = reverse_sale(cur, transaction_id=payload.transaction_id, current_user=current_user, pin=pin)

    commit_and_publish(
        conn,
        tx["event_id"],
        [("order.voided", sale_notice(tx["id"], tx["tenant_event_id"]))],
    )
    return sale_for_viewer(response, current_user)
