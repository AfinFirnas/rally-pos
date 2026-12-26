"""A brand's booth at one event (tenant_events): analytics and profile."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection, errors as pg_errors

from ...database import get_db
from ...identity.dependencies import require_booth
from ...schemas import (
    BoothAnalyticsResponse,
    BoothEnvelope,
    TenantEventOut,
    TenantOut,
    TransactionOut,
    UpdateBoothProfileRequest,
)
from ..access import require_booth_access
from ..booths_repo import (
    attach_total_buyers_one,
    booth_number_taken,
    fetch_brand,
    is_booth_number_violation,
    strip_owner_columns,
)
from ..brand_profile import brand_errors, save_brand_profile
from ..line_items import attach_transaction_items

router = APIRouter(prefix="/api/booths", tags=["booths"])


# ----------------------------------------------------------------------------
# Booth analytics & profile (tenant_events)
# ----------------------------------------------------------------------------
@router.get("/{tenant_event_id}/analytics", response_model=BoothAnalyticsResponse)
def get_booth_analytics(
    tenant_event_id: str,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothAnalyticsResponse:
    booth = require_booth_access(conn, tenant_event_id, current_user)
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT
                COALESCE(SUM(actual_amount_idr) FILTER (WHERE status = 'completed'), 0)::BIGINT AS total_sales,
                COUNT(*) FILTER (WHERE status = 'completed')::INT AS completed_cnt,
                COUNT(*) FILTER (WHERE status = 'voided')::INT AS voided_cnt,
                COUNT(DISTINCT participant_id) FILTER (WHERE status = 'completed')::INT AS total_buyers
            FROM public.transactions
            WHERE tenant_event_id = %s
            """,
            (tenant_event_id,),
        )
        agg = cur.fetchone()

        cur.execute(
            """
            SELECT * FROM public.transactions
            WHERE tenant_event_id = %s
            ORDER BY created_at DESC
            LIMIT 50
            """,
            (tenant_event_id,),
        )
        recent_txs = attach_transaction_items(cur, cur.fetchall())

        brand = fetch_brand(cur, booth["tenant_id"])

    tenant_event = {**strip_owner_columns(booth), "total_buyers": int(agg["total_buyers"])}
    return BoothAnalyticsResponse(
        tenant=TenantOut.model_validate(brand),
        tenant_event=TenantEventOut.model_validate(tenant_event),
        total_sales_idr=int(agg["total_sales"]),
        completed_transactions_count=int(agg["completed_cnt"]),
        voided_transactions_count=int(agg["voided_cnt"]),
        total_buyers=int(agg["total_buyers"]),
        unique_stamps_count=int(booth["unique_stamps_count"]),
        recent_transactions=[TransactionOut.model_validate(tx) for tx in recent_txs],
    )


@router.patch("/{tenant_event_id}", response_model=BoothEnvelope)
def update_booth_profile(
    tenant_event_id: str,
    payload: UpdateBoothProfileRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothEnvelope:
    booth = require_booth_access(conn, tenant_event_id, current_user)
    sent = payload.model_fields_set
    clean_booth_number = payload.booth_number.strip().upper() if payload.booth_number is not None else None
    now = datetime.now(timezone.utc)

    try:
        with brand_errors(), conn.transaction():
            with conn.cursor() as cur:
                # Brand-level (global) fields
                brand = save_brand_profile(cur, booth["tenant_id"], payload, now)

                # Event-level booth fields
                cur.execute(
                    """
                    UPDATE public.tenant_events
                    SET booth_number = COALESCE(%s, booth_number),
                        stamp_image_url = CASE WHEN %s THEN %s ELSE stamp_image_url END,
                        updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (
                        clean_booth_number,
                        "stamp_image_url" in sent,
                        (payload.stamp_image_url or "").strip() or None,
                        now,
                        tenant_event_id,
                    ),
                )
                updated = attach_total_buyers_one(cur, cur.fetchone())
    except pg_errors.UniqueViolation as exc:
        if is_booth_number_violation(exc) and clean_booth_number:
            raise booth_number_taken(clean_booth_number) from exc
        raise

    return BoothEnvelope(
        tenant=TenantOut.model_validate(brand),
        tenant_event=TenantEventOut.model_validate(updated),
    )
