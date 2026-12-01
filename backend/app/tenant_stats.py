"""Shared booth helpers: total_buyers, transaction line items, brand/booth lookups.

Data model (Phase 1):
    tenants            global merchant brand (owner_user_id)
    tenant_events      a brand's booth in one event (what POS, stamps and sales hang off)
    tenant_items       the brand's reusable menu
    transaction_items  immutable receipt lines of a transaction
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor, errors as pg_errors

BOOTH_NUMBER_UNIQUE_INDEX = "uq_tenant_events_event_booth_ci"
CUSTOM_AMOUNT_ITEM_NAME = "Custom Amount"


# ----------------------------------------------------------------------------
# total_buyers (distinct buyers with >= 1 completed sale, per booth)
# ----------------------------------------------------------------------------
def attach_total_buyers(
    cur: Cursor[dict[str, Any]], tenant_events: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Return tenant_events rows with `total_buyers` added (uses idx_transactions_tenant_event_status)."""
    if not tenant_events:
        return []
    ids = [str(te["id"]) for te in tenant_events]
    cur.execute(
        """
        SELECT tenant_event_id, COUNT(DISTINCT participant_id)::INT AS total_buyers
        FROM public.transactions
        WHERE status = 'completed' AND tenant_event_id = ANY(%s::UUID[])
        GROUP BY tenant_event_id
        """,
        (ids,),
    )
    counts = {str(r["tenant_event_id"]): int(r["total_buyers"]) for r in cur.fetchall()}
    return [{**te, "total_buyers": counts.get(str(te["id"]), 0)} for te in tenant_events]


def attach_total_buyers_one(
    cur: Cursor[dict[str, Any]], tenant_event: dict[str, Any]
) -> dict[str, Any]:
    return attach_total_buyers(cur, [tenant_event])[0]


# ----------------------------------------------------------------------------
# transaction_items (receipt lines)
# ----------------------------------------------------------------------------
def attach_transaction_items(
    cur: Cursor[dict[str, Any]], transactions: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Return transaction rows with an `items` list of their receipt lines."""
    if not transactions:
        return []
    ids = [str(tx["id"]) for tx in transactions]
    cur.execute(
        """
        SELECT * FROM public.transaction_items
        WHERE transaction_id = ANY(%s::UUID[])
        ORDER BY created_at ASC, id ASC
        """,
        (ids,),
    )
    by_tx: dict[str, list[dict[str, Any]]] = {}
    for row in cur.fetchall():
        by_tx.setdefault(str(row["transaction_id"]), []).append(row)
    return [{**tx, "items": by_tx.get(str(tx["id"]), [])} for tx in transactions]


def attach_transaction_items_one(
    cur: Cursor[dict[str, Any]], transaction: dict[str, Any]
) -> dict[str, Any]:
    return attach_transaction_items(cur, [transaction])[0]


def insert_transaction_items(
    cur: Cursor[dict[str, Any]],
    *,
    transaction_id: str,
    brand_id: str,
    lines: Iterable[Any] | None,
    actual_amount_idr: int,
    created_at: datetime,
) -> list[dict[str, Any]]:
    """Persist the checkout keranjang as immutable snapshots.

    `lines` are CheckoutItemIn models (or None). Catalog lines must reference the
    booth brand's own menu; prices/names are snapshotted as charged. With no lines
    (keypad-only sale) a single ad-hoc "Custom Amount" line is stored so every
    receipt is itemized. Callers have already verified sum(lines) == amount.
    """
    line_list = list(lines or [])
    catalog_ids = sorted({str(line.tenant_item_id) for line in line_list if line.tenant_item_id})
    catalog: dict[str, dict[str, Any]] = {}
    if catalog_ids:
        cur.execute(
            "SELECT id, tenant_id, item_name FROM public.tenant_items WHERE id = ANY(%s::UUID[])",
            (catalog_ids,),
        )
        catalog = {str(r["id"]): r for r in cur.fetchall()}
        foreign = [cid for cid in catalog_ids if str(catalog.get(cid, {}).get("tenant_id")) != str(brand_id)]
        if foreign:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Checkout items must come from this booth's own menu.",
            )

    if not line_list:
        rows = [(None, CUSTOM_AMOUNT_ITEM_NAME, actual_amount_idr, 1)]
    else:
        rows = [
            (
                str(line.tenant_item_id) if line.tenant_item_id else None,
                line.item_name.strip() or (catalog.get(str(line.tenant_item_id), {}).get("item_name") or "Item"),
                int(line.unit_price_idr),
                int(line.quantity),
            )
            for line in line_list
        ]

    inserted: list[dict[str, Any]] = []
    for ordinal, (item_id, name, unit_price, qty) in enumerate(rows):
        cur.execute(
            """
            INSERT INTO public.transaction_items (
                id, transaction_id, tenant_item_id, item_name_snapshot,
                unit_price_idr, quantity, subtotal_idr, created_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s + make_interval(secs => %s))
            RETURNING *
            """,
            (
                str(uuid.uuid4()),
                transaction_id,
                item_id,
                name,
                unit_price,
                qty,
                unit_price * qty,
                created_at,
                ordinal / 1_000_000,  # keep receipt line order stable
            ),
        )
        inserted.append(cur.fetchone())
    return inserted


# ----------------------------------------------------------------------------
# Brand / booth lookups
# ----------------------------------------------------------------------------
def fetch_brand(cur: Cursor[dict[str, Any]], tenant_id: Any) -> dict[str, Any] | None:
    cur.execute("SELECT * FROM public.tenants WHERE id = %s", (str(tenant_id),))
    return cur.fetchone()


def fetch_user_booth(
    cur: Cursor[dict[str, Any]], *, event_id: str, user_id: str, for_update: bool = False
) -> dict[str, Any] | None:
    """The caller's booth (tenant_events row) at an event, via brand ownership."""
    cur.execute(
        f"""
        SELECT te.*
        FROM public.tenant_events te
        JOIN public.tenants t ON t.id = te.tenant_id
        WHERE te.event_id = %s AND t.owner_user_id = %s
        ORDER BY te.created_at ASC
        LIMIT 1
        {"FOR UPDATE OF te" if for_update else ""}
        """,
        (event_id, user_id),
    )
    return cur.fetchone()


def fetch_booth_with_owner(
    cur: Cursor[dict[str, Any]], tenant_event_id: str, *, for_update: bool = False
) -> dict[str, Any] | None:
    """tenant_events row plus `owner_user_id` and `brand_name` of its brand."""
    cur.execute(
        f"""
        SELECT te.*, t.owner_user_id, t.brand_name
        FROM public.tenant_events te
        JOIN public.tenants t ON t.id = te.tenant_id
        WHERE te.id = %s
        {"FOR UPDATE OF te" if for_update else ""}
        """,
        (tenant_event_id,),
    )
    return cur.fetchone()


def strip_owner_columns(row: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in row.items() if k not in ("owner_user_id", "brand_name")}


# ----------------------------------------------------------------------------
# Booth-number conflicts (409)
# ----------------------------------------------------------------------------
def booth_number_taken(booth_number: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail=f'Booth number "{booth_number}" is already taken at this event. Choose a different booth number.',
    )


def is_booth_number_violation(exc: pg_errors.UniqueViolation) -> bool:
    return exc.diag.constraint_name == BOOTH_NUMBER_UNIQUE_INDEX
