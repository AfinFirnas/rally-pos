from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, errors as pg_errors

from ..database import get_db
from ..item_stock import migration_011_missing
from ..media import MIGRATION_004_MISSING
from ..qris import QrisError, clean_qris_payload
from ..roles import BUYER, MERCHANT, attach_roles_one, grant_role, is_organizer
from ..schemas import (
    BoothAnalyticsResponse,
    BoothEnvelope,
    BoothItemEnvelope,
    CreateBoothItemRequest,
    CreateTenantProfileRequest,
    DeleteBoothItemResponse,
    TenantEventOut,
    TenantItemOut,
    TenantOut,
    TenantProfileResponse,
    TransactionOut,
    UpdateBoothItemRequest,
    UpdateBoothProfileRequest,
    UserOut,
)
from ..security import get_current_user, require_booth
from ..tenant_stats import (
    attach_total_buyers_one,
    attach_transaction_items,
    booth_number_taken,
    fetch_booth_with_owner,
    is_booth_number_violation,
    strip_owner_columns,
)
from ..walkup import migration_006_missing

# Per-event booth endpoints (keyed by tenant_events.id)
router = APIRouter(prefix="/api/booths", tags=["booths"])
# Global brand endpoints (keyed by tenants.id): the reusable menu
tenants_router = APIRouter(prefix="/api/tenants", tags=["tenants"])


MIGRATION_007_MISSING = (
    "Tenant social handles are not available yet: "
    "apply sql/migrations/007_phase11_reusable_tenant.sql."
)


def _migration_004_missing(exc: pg_errors.UndefinedColumn) -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_004_MISSING)


def _item_column_missing(exc: pg_errors.UndefinedColumn) -> HTTPException:
    """tenant_items.stock_qty -> migration 011; anything else (image_url) -> 004."""
    if "stock_qty" in str(exc):
        return migration_011_missing()
    return _migration_004_missing(exc)


def _missing_column_error(exc: pg_errors.UndefinedColumn) -> HTTPException:
    """503 naming the migration that adds the missing column."""
    if "social_handle" in str(exc):
        return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_007_MISSING)
    return migration_006_missing()


def _brand_name_taken(exc: pg_errors.UniqueViolation) -> bool:
    return exc.diag.constraint_name == "uq_tenants_owner_brand_ci"


def _assert_owner(owner_user_id: Any, current_user: dict[str, Any], message: str) -> None:
    if not is_organizer(current_user) and str(owner_user_id) != str(current_user["id"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=message)


def _assert_booth_access(
    conn: Connection[dict[str, Any]],
    tenant_event_id: str,
    current_user: dict[str, Any],
) -> dict[str, Any]:
    with conn.cursor() as cur:
        booth = fetch_booth_with_owner(cur, tenant_event_id)
    if not booth:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth not found.")
    _assert_owner(booth["owner_user_id"], current_user, "You do not have permission to manage this booth.")
    return booth


def _assert_brand_access(
    conn: Connection[dict[str, Any]],
    tenant_id: str,
    current_user: dict[str, Any],
) -> dict[str, Any]:
    with conn.cursor() as cur:
        cur.execute("SELECT * FROM public.tenants WHERE id = %s", (tenant_id,))
        brand = cur.fetchone()
    if not brand:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Brand not found.")
    _assert_owner(brand["owner_user_id"], current_user, "You do not have permission to manage this brand.")
    return brand


# ----------------------------------------------------------------------------
# Booth analytics & profile (tenant_events)
# ----------------------------------------------------------------------------
@router.get("/{tenant_event_id}/analytics", response_model=BoothAnalyticsResponse)
def get_booth_analytics(
    tenant_event_id: str,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothAnalyticsResponse:
    booth = _assert_booth_access(conn, tenant_event_id, current_user)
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

        cur.execute("SELECT * FROM public.tenants WHERE id = %s", (booth["tenant_id"],))
        brand = cur.fetchone()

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
    booth = _assert_booth_access(conn, tenant_event_id, current_user)
    sent = payload.model_fields_set
    clean_booth_number = payload.booth_number.strip().upper() if payload.booth_number is not None else None
    now = datetime.now(timezone.utc)

    # qris_payload is only written when sent, so other profile edits keep
    # working on databases without migration 006.
    qris_assignment = ""
    qris_params: tuple[Any, ...] = ()
    if "qris_payload" in sent:
        try:
            qris_params = (clean_qris_payload(payload.qris_payload),)
        except QrisError as exc:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
        qris_assignment = "qris_payload = %s,"
    # Same for social_handle (migration 007).
    social_assignment = ""
    social_params: tuple[Any, ...] = ()
    if "social_handle" in sent:
        social_assignment = "social_handle = %s,"
        social_params = (payload.social_handle,)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                # Brand-level (global) fields
                cur.execute(
                    f"""
                    UPDATE public.tenants
                    SET brand_name = COALESCE(%s, brand_name),
                        description = COALESCE(%s, description),
                        default_stamp_image_url = CASE WHEN %s THEN %s ELSE default_stamp_image_url END,
                        {qris_assignment}
                        {social_assignment}
                        updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (
                        payload.brand_name.strip() if payload.brand_name is not None else None,
                        payload.description.strip() if payload.description is not None else None,
                        "default_stamp_image_url" in sent,
                        (payload.default_stamp_image_url or "").strip() or None,
                        *qris_params,
                        *social_params,
                        now,
                        booth["tenant_id"],
                    ),
                )
                brand = cur.fetchone()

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
    except pg_errors.UndefinedColumn as exc:
        raise _missing_column_error(exc) from exc
    except pg_errors.UniqueViolation as exc:
        if is_booth_number_violation(exc) and clean_booth_number:
            raise booth_number_taken(clean_booth_number) from exc
        if _brand_name_taken(exc):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="You already have another brand with this name.",
            ) from exc
        raise

    return BoothEnvelope(
        tenant=TenantOut.model_validate(brand),
        tenant_event=TenantEventOut.model_validate(updated),
    )


# ----------------------------------------------------------------------------
# Phase 11: reusable account-level Tenant profile (no event / booth / ticket)
# ----------------------------------------------------------------------------
@tenants_router.post("", response_model=TenantProfileResponse, status_code=status.HTTP_201_CREATED)
def create_tenant_profile(
    payload: CreateTenantProfileRequest,
    current_user: dict[str, Any] = Depends(get_current_user),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TenantProfileResponse:
    """Create the caller's Tenant brand once, before joining any event.

    Grants the global merchant role (unlocking the Visitor / Tenant switcher)
    and switches the caller to Tenant mode. Booths are added per event later
    via POST /api/events/{event_id}/link-booth, reusing this brand's menu and
    QRIS. Optional columns are only written when sent, so a database without
    migration 006 / 007 still accepts a name-only profile.
    """
    user_id = str(current_user["id"])
    now = datetime.now(timezone.utc)

    columns = ["id", "owner_user_id", "brand_name", "description", "default_stamp_image_url"]
    values: list[Any] = [
        str(uuid.uuid4()),
        user_id,
        payload.brand_name,
        (payload.description or "").strip() or "Independent creator booth.",
        None,
    ]
    try:
        qris_payload = clean_qris_payload(payload.qris_payload)
    except QrisError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)) from exc
    if qris_payload is not None:
        columns.append("qris_payload")
        values.append(qris_payload)
    if payload.social_handle is not None:
        columns.append("social_handle")
        values.append(payload.social_handle)
    columns += ["created_at", "updated_at"]
    values += [now, now]
    insert_sql = (
        f"INSERT INTO public.tenants ({', '.join(columns)}) "
        f"VALUES ({', '.join(['%s'] * len(values))}) RETURNING *"
    )

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(insert_sql, tuple(values))
                brand = cur.fetchone()

                grant_role(cur, user_id=user_id, role=BUYER)
                grant_role(cur, user_id=user_id, role=MERCHANT)
                cur.execute(
                    """
                    UPDATE public.users
                    SET active_view_mode = 'merchant', updated_at = %s
                    WHERE id = %s
                    RETURNING *
                    """,
                    (now, user_id),
                )
                updated_user = attach_roles_one(cur, cur.fetchone())
    except pg_errors.UndefinedColumn as exc:
        raise _missing_column_error(exc) from exc
    except pg_errors.UniqueViolation as exc:
        if _brand_name_taken(exc):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="You already have a Tenant brand with this name.",
            ) from exc
        raise

    return TenantProfileResponse(
        user=UserOut.model_validate(updated_user),
        tenant=TenantOut.model_validate(brand),
    )


# ----------------------------------------------------------------------------
# Global brand menu (tenant_items keyed by tenants.id)
# ----------------------------------------------------------------------------
@tenants_router.post(
    "/{tenant_id}/items",
    response_model=BoothItemEnvelope,
    status_code=status.HTTP_201_CREATED,
)
def create_menu_item(
    tenant_id: str,
    payload: CreateBoothItemRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothItemEnvelope:
    _assert_brand_access(conn, tenant_id, current_user)
    # image_url is only written when a photo was sent, so photo-less items can
    # still be created before migration 004 has added the column.
    columns = ["id", "tenant_id", "item_name", "price_idr", "sort_order", "is_active", "created_at"]
    if payload.image_url:
        columns.append("image_url")
    # Same for stock (migration 011): unlimited items never name the column.
    if payload.stock_qty is not None:
        columns.append("stock_qty")
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                sort_order = payload.sort_order
                if sort_order is None:
                    cur.execute(
                        "SELECT COALESCE(MAX(sort_order), 0)::INT + 1 AS next_order FROM public.tenant_items WHERE tenant_id = %s",
                        (tenant_id,),
                    )
                    sort_order = int(cur.fetchone()["next_order"])

                values: list[Any] = [
                    str(uuid.uuid4()),
                    tenant_id,
                    payload.item_name.strip(),
                    payload.price_idr,
                    sort_order,
                    payload.is_active,
                    datetime.now(timezone.utc),
                ]
                if payload.image_url:
                    values.append(payload.image_url)
                if payload.stock_qty is not None:
                    values.append(payload.stock_qty)
                cur.execute(
                    f"""
                    INSERT INTO public.tenant_items ({", ".join(columns)})
                    VALUES ({", ".join(["%s"] * len(columns))})
                    RETURNING *
                    """,
                    tuple(values),
                )
                item = cur.fetchone()
    except pg_errors.UndefinedColumn as exc:
        raise _item_column_missing(exc) from exc

    return BoothItemEnvelope(item=TenantItemOut.model_validate(item))


@tenants_router.patch("/{tenant_id}/items/{item_id}", response_model=BoothItemEnvelope)
def update_menu_item(
    tenant_id: str,
    item_id: str,
    payload: UpdateBoothItemRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothItemEnvelope:
    """Editing a menu price never touches past receipts (transaction_items are snapshots)."""
    _assert_brand_access(conn, tenant_id, current_user)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM public.tenant_items WHERE id = %s AND tenant_id = %s FOR UPDATE",
                    (item_id, tenant_id),
                )
                existing = cur.fetchone()
                if not existing:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Catalog item not found.",
                    )

                # image_url is only touched when the client sent it (null removes the photo).
                image_assignment = ""
                image_params: tuple[Any, ...] = ()
                if payload.image_sent and payload.image_url != existing.get("image_url"):
                    image_assignment = ", image_url = %s"
                    image_params = (payload.image_url,)

                # Phase 13: stock is only touched when sent. A number sets the
                # count (restock / correction), null makes the item unlimited.
                # The row is locked FOR UPDATE above, so a checkout running at
                # the same moment waits and then sees the new count.
                stock_assignment = ""
                stock_params: tuple[Any, ...] = ()
                if payload.stock_sent and (
                    payload.stock_qty is not None or "stock_qty" in existing
                ):
                    stock_assignment = ", stock_qty = %s"
                    stock_params = (payload.stock_qty,)

                cur.execute(
                    f"""
                    UPDATE public.tenant_items
                    SET item_name = %s,
                        price_idr = %s,
                        is_active = %s,
                        sort_order = %s{image_assignment}{stock_assignment}
                    WHERE id = %s AND tenant_id = %s
                    RETURNING *
                    """,
                    (
                        payload.item_name.strip() if payload.item_name is not None else existing["item_name"],
                        payload.price_idr if payload.price_idr is not None else existing["price_idr"],
                        payload.is_active if payload.is_active is not None else existing["is_active"],
                        payload.sort_order if payload.sort_order is not None else existing["sort_order"],
                        *image_params,
                        *stock_params,
                        item_id,
                        tenant_id,
                    ),
                )
                updated = cur.fetchone()
    except pg_errors.UndefinedColumn as exc:
        raise _item_column_missing(exc) from exc

    return BoothItemEnvelope(item=TenantItemOut.model_validate(updated))


@tenants_router.delete("/{tenant_id}/items/{item_id}", response_model=DeleteBoothItemResponse)
def delete_menu_item(
    tenant_id: str,
    item_id: str,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> DeleteBoothItemResponse:
    """Past receipt lines keep their snapshot; their tenant_item_id becomes NULL."""
    _assert_brand_access(conn, tenant_id, current_user)
    with conn.transaction():
        with conn.cursor() as cur:
            cur.execute(
                "DELETE FROM public.tenant_items WHERE id = %s AND tenant_id = %s RETURNING id",
                (item_id, tenant_id),
            )
            deleted = cur.fetchone()
            if not deleted:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Catalog item not found.",
                )

    return DeleteBoothItemResponse(ok=True, id=str(deleted["id"]))
