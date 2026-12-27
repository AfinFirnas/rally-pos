"""Organizer: how much photo storage is used, and extra space for single brands.

Shows sizes and counts only; organizers cannot open a cosplayer's photos.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends
from psycopg import Connection

from ...config import BYTES_PER_MB
from ...database import get_db
from ...identity.dependencies import require_organizer
from ...schemas import (
    BrandStorageOut,
    StorageOverviewResponse,
    StorageQuotaResponse,
    UpdateStorageQuotaRequest,
)
from .. import albums, quota
from ..storage import storage_settings

router = APIRouter(prefix="/api/organizer/storage", tags=["organizer"])

Row = dict[str, Any]

BRAND_NOT_FOUND_MESSAGE = "Brand not found."


@router.get("", response_model=StorageOverviewResponse)
def get_storage_overview(
    _: Row = Depends(require_organizer),
    conn: Connection[Row] = Depends(get_db),
) -> StorageOverviewResponse:
    limits = storage_settings()
    with conn.cursor() as cur:
        albums.require_digital_tables(cur)
        brands = quota.storage_by_brand(cur)
        used_bytes = quota.total_used_bytes(cur)
        banner_count, banner_bytes = quota.banner_usage(cur)
    return StorageOverviewResponse(
        used_bytes=used_bytes,
        event_banner_count=banner_count,
        event_banner_bytes=banner_bytes,
        max_bytes=limits.max_storage_bytes,
        default_quota_mb=limits.default_booth_quota_mb,
        brands=[
            BrandStorageOut(**brand, quota_bytes=quota.effective_quota_mb(brand) * BYTES_PER_MB) for brand in brands
        ],
    )


@router.patch("/brands/{tenant_id}", response_model=StorageQuotaResponse)
def set_storage_quota(
    tenant_id: str,
    payload: UpdateStorageQuotaRequest,
    _: Row = Depends(require_organizer),
    conn: Connection[Row] = Depends(get_db),
) -> StorageQuotaResponse:
    """A quota below what a brand already uses keeps its photos and only stops new uploads."""
    brand_id = albums.uuid_or_404(tenant_id, BRAND_NOT_FOUND_MESSAGE)
    with albums.write_cursor(conn) as cur:
        albums.require_digital_tables(cur)
        cur.execute(
            "UPDATE public.tenants SET storage_quota_mb = %s WHERE id = %s RETURNING id, storage_quota_mb",
            (payload.storage_quota_mb, brand_id),
        )
        brand = cur.fetchone()
        if not brand:
            raise albums.not_found(BRAND_NOT_FOUND_MESSAGE)
    return StorageQuotaResponse(
        tenant_id=brand["id"],
        storage_quota_mb=brand["storage_quota_mb"],
        quota_bytes=quota.effective_quota_mb(brand) * BYTES_PER_MB,
    )
