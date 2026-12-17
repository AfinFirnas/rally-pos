"""Organizer sales oversight: the Master Dual-IDR Ledger and flagged sales."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection

from ...database import get_db
from ...identity.dependencies import require_organizer
from ..ledger_page import LEDGER_DEFAULT_LIMIT, LEDGER_MAX_LIMIT, fetch_ledger_page
from ...schemas import LedgerPageResponse, LedgerStatusFilter, TransactionEnvelope, TransactionOut
from ..line_items import attach_transaction_items_one

router = APIRouter(prefix="/api/organizer", tags=["organizer"])


@router.post("/transactions/{transaction_id}/dismiss-flag", response_model=TransactionEnvelope)
def dismiss_transaction_flag(
    transaction_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TransactionEnvelope:
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE public.transactions
                SET is_flagged = FALSE
                WHERE id = %s
                RETURNING *
                """,
                (transaction_id,),
            )
            updated = cur.fetchone()
            if not updated:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Transaction not found.",
                )
            updated = attach_transaction_items_one(cur, updated)

    return TransactionEnvelope(transaction=TransactionOut.model_validate(updated))


@router.get("/ledger", response_model=LedgerPageResponse)
def get_master_ledger(
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
    event_id: Annotated[str | None, Query(description="Limit to one event (omit for all events).")] = None,
    status_filter: Annotated[LedgerStatusFilter, Query(alias="status")] = "all",
    q: Annotated[str | None, Query(max_length=80, description="Visitor, QR, booth, brand or event name.")] = None,
    limit: Annotated[int, Query(ge=1, le=LEDGER_MAX_LIMIT)] = LEDGER_DEFAULT_LIMIT,
    cursor: Annotated[str | None, Query(max_length=512)] = None,
) -> LedgerPageResponse:
    """Master Dual-IDR Ledger, newest first, `limit` rows per page.

    Pass the previous page's `next_cursor` as `cursor` to load more; `has_more`
    is false on the last page. `total_count` counts every row matching the
    filters (independent of the cursor).
    """
    with conn.cursor() as cur:
        return fetch_ledger_page(
            cur,
            event_id=event_id,
            status_filter=status_filter,
            search=q,
            limit=limit,
            cursor=cursor,
        )
