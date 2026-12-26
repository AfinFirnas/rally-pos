"""Floor Traffic Radar (Phase 23): which booths need visitors."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection

from ...database import get_db
from ...identity.dependencies import require_organizer
from ...schemas import FloorTrafficBoothOut, FloorTrafficResponse
from ..repo import event_not_found, require_event
from ..rules import ORGANIZER_OWNED_BOOTH_PREDICATE

router = APIRouter(prefix="/api/organizer", tags=["organizer"])


@router.get("/events/{event_id}/floor-traffic", response_model=FloorTrafficResponse)
def get_floor_traffic(
    event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> FloorTrafficResponse:
    """Every booth registered at the event, coldest first. A booth without a
    confirmed sale is there with zeros: it is the one the radar is for."""
    try:
        event_uuid = str(uuid.UUID(event_id))
    except ValueError as exc:
        raise event_not_found() from exc
    with conn.cursor() as cur:
        require_event(cur, event_uuid)
        cur.execute(
            f"""
            SELECT te.id AS tenant_event_id, te.tenant_id, te.booth_number, t.brand_name,
                   {ORGANIZER_OWNED_BOOTH_PREDICATE} AS is_organizer_booth,
                   COUNT(tx.id)::INT AS order_count,
                   COUNT(DISTINCT tx.participant_id)::INT AS unique_buyers,
                   COALESCE(SUM(tx.actual_amount_idr), 0)::BIGINT AS total_revenue_idr,
                   MAX(tx.created_at) AS last_sale_at
            FROM public.tenant_events te
            JOIN public.tenants t ON t.id = te.tenant_id
            LEFT JOIN public.transactions tx ON tx.tenant_event_id = te.id AND tx.status = 'completed'
            WHERE te.event_id = %s
            GROUP BY te.id, t.id
            ORDER BY unique_buyers, order_count, total_revenue_idr, LOWER(te.booth_number)
            """,
            (event_uuid,),
        )
        rows = cur.fetchall()
    return FloorTrafficResponse(event_id=event_uuid, booths=[FloorTrafficBoothOut.model_validate(r) for r in rows])
