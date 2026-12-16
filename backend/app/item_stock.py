"""Phase 13: per-SKU stock tracking (tenant_items.stock_qty, migration 011).

stock_qty semantics: NULL = unlimited / untracked, > 0 = tracked, 0 = Sold Out.

Every function here runs inside the caller's transaction, so a checkout that
runs out of stock on its 2nd line rolls back the decrement of its 1st line
together with the order itself (no partial deductions).
"""

from __future__ import annotations

import uuid
from collections import OrderedDict
from collections.abc import Iterable
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

MIGRATION_011_MISSING_MESSAGE = (
    "Item stock tracking is not available yet: apply sql/migrations/011_phase13_item_stock.sql."
)

OUT_OF_STOCK_CODE = "OUT_OF_STOCK"

# Positive-only cache: once the column exists it does not go away.
_stock_column_seen = False


def stock_column_present(cur: Cursor[dict[str, Any]]) -> bool:
    """True once migration 011 is applied (checked without aborting the transaction)."""
    global _stock_column_seen
    if _stock_column_seen:
        return True
    cur.execute(
        """
        SELECT 1 AS ok FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'tenant_items' AND column_name = 'stock_qty'
        """
    )
    _stock_column_seen = cur.fetchone() is not None
    return _stock_column_seen


def migration_011_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_011_MISSING_MESSAGE)


def out_of_stock_message(item_name: str, available_qty: int) -> str:
    if available_qty <= 0:
        return f'"{item_name}" is sold out.'
    return f'Only {available_qty} of "{item_name}" left in stock.'


class OutOfStockError(HTTPException):
    """409 with a structured `stock` payload (see main.http_exception_handler)."""

    def __init__(self, *, tenant_item_id: str, item_name: str, requested_qty: int, available_qty: int) -> None:
        super().__init__(
            status_code=status.HTTP_409_CONFLICT,
            detail=out_of_stock_message(item_name, available_qty),
        )
        self.stock: dict[str, Any] = {
            "code": OUT_OF_STOCK_CODE,
            "tenant_item_id": tenant_item_id,
            "item_name": item_name,
            "requested_qty": requested_qty,
            "available_qty": max(0, available_qty),
        }


def _quantities_by_item(lines: Iterable[Any]) -> "OrderedDict[str, int]":
    """Sum quantities per catalog item (custom-amount lines have no item and are skipped).

    Sorted by id so concurrent checkouts lock tenant_items rows in one order
    (no deadlocks between two carts that share items).
    """
    totals: dict[str, int] = {}
    for line in lines:
        item_id = getattr(line, "tenant_item_id", None)
        if not item_id:
            continue
        key = str(uuid.UUID(str(item_id)))
        totals[key] = totals.get(key, 0) + int(getattr(line, "quantity"))
    return OrderedDict(sorted(totals.items()))


def deduct_stock(cur: Cursor[dict[str, Any]], lines: Iterable[Any]) -> list[dict[str, Any]]:
    """Atomically take stock for every tracked catalog line of a new order.

    Raises OutOfStockError (409) on the first line that does not fit; the
    caller's transaction then rolls back every earlier decrement. Untracked
    (NULL) items are left alone. Returns the current rows of the order's
    catalog items (tracked or not) for the POS to refresh its tiles.
    """
    wanted = _quantities_by_item(lines)
    if not wanted or not stock_column_present(cur):
        return []
    for item_id, qty in wanted.items():
        cur.execute(
            """
            UPDATE public.tenant_items
            SET stock_qty = stock_qty - %s
            WHERE id = %s AND stock_qty IS NOT NULL AND stock_qty >= %s
            RETURNING id
            """,
            (qty, item_id, qty),
        )
        if cur.fetchone() is not None:
            continue
        # 0 rows: either untracked (fine) or not enough left (reject).
        cur.execute(
            "SELECT id, item_name, stock_qty FROM public.tenant_items WHERE id = %s",
            (item_id,),
        )
        row = cur.fetchone()
        if row is None or row["stock_qty"] is None:
            continue
        raise OutOfStockError(
            tenant_item_id=item_id,
            item_name=str(row["item_name"]),
            requested_qty=qty,
            available_qty=int(row["stock_qty"]),
        )
    return fetch_items(cur, wanted.keys())


def restore_stock(cur: Cursor[dict[str, Any]], transaction_id: Any) -> list[dict[str, Any]]:
    """Put a voided order's catalog quantities back (tracked items only).

    Items that are now unlimited (NULL) stay NULL; deleted items are skipped
    (their receipt lines have tenant_item_id NULL).
    """
    if not stock_column_present(cur):
        return []
    cur.execute(
        """
        SELECT tenant_item_id, SUM(quantity)::INT AS qty
        FROM public.transaction_items
        WHERE transaction_id = %s AND tenant_item_id IS NOT NULL
        GROUP BY tenant_item_id
        ORDER BY tenant_item_id
        """,
        (str(transaction_id),),
    )
    rows = cur.fetchall()
    for row in rows:
        cur.execute(
            """
            UPDATE public.tenant_items
            SET stock_qty = stock_qty + %s
            WHERE id = %s AND stock_qty IS NOT NULL
            """,
            (int(row["qty"]), row["tenant_item_id"]),
        )
    return fetch_items(cur, [str(r["tenant_item_id"]) for r in rows])


def transaction_item_ids(cur: Cursor[dict[str, Any]], transaction_id: Any) -> list[str]:
    cur.execute(
        """
        SELECT DISTINCT tenant_item_id FROM public.transaction_items
        WHERE transaction_id = %s AND tenant_item_id IS NOT NULL
        """,
        (str(transaction_id),),
    )
    return [str(r["tenant_item_id"]) for r in cur.fetchall()]


def fetch_items(cur: Cursor[dict[str, Any]], item_ids: Iterable[str]) -> list[dict[str, Any]]:
    ids = sorted({str(i) for i in item_ids})
    if not ids:
        return []
    cur.execute(
        "SELECT * FROM public.tenant_items WHERE id = ANY(%s::UUID[]) ORDER BY sort_order ASC, created_at ASC",
        (ids,),
    )
    return cur.fetchall()
