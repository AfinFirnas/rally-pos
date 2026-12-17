"""Booth (tenant_events) and brand (tenants) lookups shared by every domain.

Data model (Phase 1):
    tenants            global merchant brand (owner_user_id)
    tenant_events      a brand's booth in one event (what POS, stamps and sales hang off)
    tenant_items       the brand's reusable menu
    transaction_items  immutable receipt lines of a transaction
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor, errors as pg_errors

BOOTH_NUMBER_UNIQUE_INDEX = "uq_tenant_events_event_booth_ci"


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
