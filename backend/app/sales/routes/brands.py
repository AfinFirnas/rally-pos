"""A Tenant brand (tenants): created once per account, with a reusable menu.

Booths join events later via POST /api/events/{event_id}/link-booth and reuse
the brand's menu and QRIS.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, errors as pg_errors

from ...database import get_db
from ...identity.dependencies import get_current_user, require_booth
from ...identity.roles import BUYER, MERCHANT, attach_roles_one, grant_role
from ...schemas import (
    BoothItemEnvelope,
    CreateBoothItemRequest,
    CreateTenantProfileRequest,
    DeleteBoothItemResponse,
    TenantItemOut,
    TenantOut,
    TenantProfileResponse,
    UpdateBoothItemRequest,
    UserOut,
)
from ..access import brand_column_missing, is_brand_name_taken, item_column_missing, require_brand_access
from ..qris import QrisError, clean_qris_payload

router = APIRouter(prefix="/api/tenants", tags=["tenants"])


# ----------------------------------------------------------------------------
# Phase 11: reusable account-level Tenant profile (no event / booth / ticket)
# ----------------------------------------------------------------------------
@router.post("", response_model=TenantProfileResponse, status_code=status.HTTP_201_CREATED)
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
        raise brand_column_missing(exc) from exc
    except pg_errors.UniqueViolation as exc:
        if is_brand_name_taken(exc):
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
@router.post(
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
    require_brand_access(conn, tenant_id, current_user)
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
        raise item_column_missing(exc) from exc

    return BoothItemEnvelope(item=TenantItemOut.model_validate(item))


@router.patch("/{tenant_id}/items/{item_id}", response_model=BoothItemEnvelope)
def update_menu_item(
    tenant_id: str,
    item_id: str,
    payload: UpdateBoothItemRequest,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> BoothItemEnvelope:
    """Editing a menu price never touches past receipts (transaction_items are snapshots)."""
    require_brand_access(conn, tenant_id, current_user)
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
        raise item_column_missing(exc) from exc

    return BoothItemEnvelope(item=TenantItemOut.model_validate(updated))


@router.delete("/{tenant_id}/items/{item_id}", response_model=DeleteBoothItemResponse)
def delete_menu_item(
    tenant_id: str,
    item_id: str,
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> DeleteBoothItemResponse:
    """Past receipt lines keep their snapshot; their tenant_item_id becomes NULL."""
    require_brand_access(conn, tenant_id, current_user)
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
