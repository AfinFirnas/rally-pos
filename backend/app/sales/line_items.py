"""Receipt lines: server-side keranjang pricing and transaction_items rows.

A sale is always itemized. Catalog lines take the current tenant_items price;
typed amounts become ad-hoc lines. Rows are immutable snapshots, so editing or
deleting a menu item never changes a past receipt.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..digital.entitlements import digital_tables_present

CUSTOM_AMOUNT_ITEM_NAME = "Custom Amount"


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


@dataclass(frozen=True)
class PricedLine:
    """A keranjang line priced by the server (catalog lines use the DB price)."""

    tenant_item_id: str | None
    item_name: str
    unit_price_idr: int
    quantity: int
    # Phase 17b: the photo pack this line unlocks for its buyer.
    digital_album_id: str | None = None

    @property
    def subtotal_idr(self) -> int:
        return self.unit_price_idr * self.quantity


def _is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (TypeError, ValueError):
        return False
    return True


FOREIGN_ITEMS_MESSAGE = "Checkout items must come from this booth's own menu."


def hidden_item_message(item_name: str) -> str:
    return f'"{item_name}" is no longer on sale. Remove it from the cart and try again.'


ZERO_TOTAL_MESSAGE = "Checkout total must be greater than zero."


def price_checkout_lines(
    cur: Cursor[dict[str, Any]],
    *,
    brand_id: str,
    lines: Iterable[Any] | None,
    keypad_amount_idr: int,
) -> tuple[list[PricedLine], int]:
    """Price the keranjang on the server. Returns (lines, order_total_idr).

    Catalog lines (tenant_item_id set) always take the CURRENT tenant_items
    price and name; any client-sent unit price, name or total is ignored. They
    must belong to the booth's own brand menu (else 422). Ad-hoc lines (no
    tenant_item_id) are custom amounts the cashier typed, so their entered
    price is the price. With no lines (keypad-only sale) the keypad amount
    becomes a single "Custom Amount" line, so every receipt is itemized.
    """
    line_list = list(lines or [])
    if not line_list:
        priced = [PricedLine(None, CUSTOM_AMOUNT_ITEM_NAME, int(keypad_amount_idr), 1)]
    else:
        raw_ids = {str(line.tenant_item_id) for line in line_list if line.tenant_item_id}
        if not all(_is_uuid(rid) for rid in raw_ids):
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=FOREIGN_ITEMS_MESSAGE)
        catalog_ids = sorted({str(uuid.UUID(rid)) for rid in raw_ids})
        catalog: dict[str, dict[str, Any]] = {}
        if catalog_ids:
            album_column = ", digital_album_id" if digital_tables_present(cur) else ""
            cur.execute(
                f"""
                SELECT id, tenant_id, item_name, price_idr, is_active{album_column}
                FROM public.tenant_items
                WHERE id = ANY(%s::UUID[])
                """,
                (catalog_ids,),
            )
            catalog = {str(r["id"]): r for r in cur.fetchall()}
            if any(str(catalog.get(cid, {}).get("tenant_id")) != str(brand_id) for cid in catalog_ids):
                raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=FOREIGN_ITEMS_MESSAGE)
            for item in catalog.values():
                if not item["is_active"]:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT, detail=hidden_item_message(item["item_name"])
                    )

        priced = []
        for line in line_list:
            if line.tenant_item_id:
                item = catalog[str(uuid.UUID(str(line.tenant_item_id)))]
                album_id = item.get("digital_album_id")
                priced.append(
                    PricedLine(
                        str(item["id"]),
                        str(item["item_name"]),
                        int(item["price_idr"]),
                        int(line.quantity),
                        digital_album_id=str(album_id) if album_id else None,
                    )
                )
            else:
                priced.append(
                    PricedLine(
                        None,
                        line.item_name.strip() or CUSTOM_AMOUNT_ITEM_NAME,
                        int(line.unit_price_idr),
                        int(line.quantity),
                    )
                )

    total = sum(line.subtotal_idr for line in priced)
    if total <= 0:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=ZERO_TOTAL_MESSAGE)
    return priced, total


def insert_transaction_items(
    cur: Cursor[dict[str, Any]],
    *,
    transaction_id: str,
    lines: Iterable[PricedLine],
    created_at: datetime,
) -> list[dict[str, Any]]:
    """Persist server-priced keranjang lines as immutable receipt snapshots."""
    inserted: list[dict[str, Any]] = []
    for ordinal, line in enumerate(lines):
        # digital_album_id is only named when a pack was sold (migration 015).
        album_column, album_value = (", digital_album_id", ", %s") if line.digital_album_id else ("", "")
        cur.execute(
            f"""
            INSERT INTO public.transaction_items (
                id, transaction_id, tenant_item_id, item_name_snapshot,
                unit_price_idr, quantity, subtotal_idr, created_at{album_column}
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s + make_interval(secs => %s){album_value})
            RETURNING *
            """,
            (
                str(uuid.uuid4()),
                transaction_id,
                line.tenant_item_id,
                line.item_name,
                line.unit_price_idr,
                line.quantity,
                line.subtotal_idr,
                created_at,
                ordinal / 1_000_000,  # keep receipt line order stable
                *([line.digital_album_id] if line.digital_album_id else []),
            ),
        )
        inserted.append(cur.fetchone())
    return inserted
