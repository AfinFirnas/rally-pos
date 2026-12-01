from __future__ import annotations

from typing import Any

from psycopg import Cursor


def attach_total_buyers(
    cur: Cursor[dict[str, Any]], tenants: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Return tenant rows with `total_buyers` (distinct buyers on completed sales)."""
    if not tenants:
        return []
    tenant_ids = [str(t["id"]) for t in tenants]
    cur.execute(
        """
        SELECT tenant_id, COUNT(DISTINCT participant_id)::INT AS total_buyers
        FROM public.transactions
        WHERE status = 'completed' AND tenant_id = ANY(%s::UUID[])
        GROUP BY tenant_id
        """,
        (tenant_ids,),
    )
    counts = {str(r["tenant_id"]): int(r["total_buyers"]) for r in cur.fetchall()}
    return [{**t, "total_buyers": counts.get(str(t["id"]), 0)} for t in tenants]


def attach_total_buyers_one(
    cur: Cursor[dict[str, Any]], tenant: dict[str, Any]
) -> dict[str, Any]:
    return attach_total_buyers(cur, [tenant])[0]
