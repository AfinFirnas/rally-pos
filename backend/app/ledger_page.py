"""Keyset pagination for the organizer Master Dual-IDR Ledger.

Rows are ordered newest first by (created_at DESC, id DESC); the cursor is the
(created_at, id) of the last row of the previous page, so pages stay stable
while new sales arrive (no skipped or repeated rows, unlike OFFSET). Backed by
idx_transactions_created / idx_transactions_event_created (migration 005).
"""

from __future__ import annotations

import base64
import binascii
import json
import uuid
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from .schemas import LedgerEntryOut, LedgerPageResponse, LedgerStatusFilter, TransactionOut
from .tenant_stats import attach_transaction_items
from .walkup import UNCLAIMED_LABEL, WALK_UP_LABEL

LEDGER_DEFAULT_LIMIT = 25
LEDGER_MAX_LIMIT = 100
INVALID_CURSOR_MESSAGE = "Invalid ledger cursor. Reload the ledger from the first page."

_FROM = """
    FROM public.transactions t
    JOIN public.events e ON e.id = t.event_id
    JOIN public.tenant_events te ON te.id = t.tenant_event_id
    JOIN public.tenants tn ON tn.id = te.tenant_id
    LEFT JOIN public.event_participants p ON p.id = t.participant_id
    LEFT JOIN public.users u ON u.id = p.user_id
"""
# Unclaimed walk-up sales (participant_id NULL) still appear, labeled.
_VISITOR_USERNAME = f"COALESCE(u.username, '{WALK_UP_LABEL}')"
_VISITOR_QR = f"COALESCE(p.qr_code, '{UNCLAIMED_LABEL}')"


def encode_cursor(created_at: datetime, tx_id: Any) -> str:
    raw = json.dumps({"t": created_at.isoformat(), "id": str(tx_id)}, separators=(",", ":"))
    return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii").rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        data = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
        created_at = datetime.fromisoformat(data["t"])
        tx_id = str(uuid.UUID(data["id"]))
    except (binascii.Error, ValueError, KeyError, TypeError, UnicodeError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=INVALID_CURSOR_MESSAGE) from exc
    if created_at.tzinfo is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=INVALID_CURSOR_MESSAGE)
    return created_at, tx_id


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def fetch_ledger_page(
    cur: Cursor[dict[str, Any]],
    *,
    event_id: str | None,
    status_filter: LedgerStatusFilter,
    search: str | None,
    limit: int,
    cursor: str | None,
) -> LedgerPageResponse:
    where: list[str] = []
    params: list[Any] = []

    if event_id:
        try:
            event_id = str(uuid.UUID(event_id))
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc
        where.append("t.event_id = %s")
        params.append(event_id)

    if status_filter == "completed":
        where.append("t.status = 'completed'")
    elif status_filter == "voided":
        where.append("t.status = 'voided'")
    elif status_filter == "flagged":
        where.append("t.is_flagged")

    term = (search or "").strip()
    if term:
        pattern = f"%{_escape_like(term)}%"
        where.append(
            f"({_VISITOR_USERNAME} ILIKE %s OR {_VISITOR_QR} ILIKE %s OR tn.brand_name ILIKE %s"
            " OR te.booth_number ILIKE %s OR e.name ILIKE %s)"
        )
        params.extend([pattern] * 5)

    filter_sql = f"WHERE {' AND '.join(where)}" if where else ""
    cur.execute(f"SELECT COUNT(*)::INT AS total {_FROM} {filter_sql}", params)
    total_count = int(cur.fetchone()["total"])

    page_where = list(where)
    page_params = list(params)
    if cursor:
        cursor_at, cursor_id = decode_cursor(cursor)
        page_where.append("(t.created_at, t.id) < (%s, %s::UUID)")
        page_params.extend([cursor_at, cursor_id])
    page_sql = f"WHERE {' AND '.join(page_where)}" if page_where else ""

    cur.execute(
        f"""
        SELECT t.*,
               e.name AS ledger_event_name,
               te.booth_number AS ledger_booth_number,
               tn.brand_name AS ledger_brand_name,
               {_VISITOR_USERNAME} AS ledger_visitor_username,
               {_VISITOR_QR} AS ledger_visitor_qr,
               (t.participant_id IS NULL) AS ledger_is_walk_up
        {_FROM}
        {page_sql}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT %s
        """,
        [*page_params, limit + 1],
    )
    rows = cur.fetchall()
    has_more = len(rows) > limit
    rows = rows[:limit]
    rows = attach_transaction_items(cur, rows)

    entries = [
        LedgerEntryOut(
            transaction=TransactionOut.model_validate(
                {k: v for k, v in row.items() if not k.startswith("ledger_")}
            ),
            event_name=row["ledger_event_name"],
            booth_number=row["ledger_booth_number"],
            brand_name=row["ledger_brand_name"],
            visitor_username=row["ledger_visitor_username"],
            visitor_qr=row["ledger_visitor_qr"],
            is_walk_up=bool(row["ledger_is_walk_up"]),
        )
        for row in rows
    ]
    next_cursor = encode_cursor(rows[-1]["created_at"], rows[-1]["id"]) if has_more and rows else None
    return LedgerPageResponse(
        entries=entries,
        total_count=total_count,
        has_more=has_more,
        next_cursor=next_cursor,
        limit=limit,
    )
