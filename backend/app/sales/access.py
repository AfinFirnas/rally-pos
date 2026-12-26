"""Who may manage a booth or a brand, and the 503s for missing tenant columns."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, errors as pg_errors

from ..digital.albums import migration_015_missing
from ..identity.roles import is_organizer
from ..media import MIGRATION_004_MISSING
from .booths_repo import fetch_booth_with_owner, fetch_brand
from .stock import migration_011_missing
from .walkup import migration_006_missing

Row = dict[str, Any]

MIGRATION_007_MISSING = (
    "Tenant social handles are not available yet: "
    "apply sql/migrations/007_phase11_reusable_tenant.sql."
)
MIGRATION_014_MISSING = (
    "Supporter boards are not available yet: "
    "apply sql/migrations/014_phase17a_scoring_and_supporters.sql."
)
BRAND_NOT_FOUND_MESSAGE = "Brand not found."
NOT_BRAND_MANAGER_MESSAGE = "You do not have permission to manage this brand."
BRAND_NAME_UNIQUE_INDEX = "uq_tenants_owner_brand_ci"


# ----------------------------------------------------------------------------
# Ownership (organizers may manage every booth and brand)
# ----------------------------------------------------------------------------
def assert_owner(owner_user_id: Any, current_user: Row, message: str) -> None:
    if not is_organizer(current_user) and str(owner_user_id) != str(current_user["id"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=message)


def require_booth_access(conn: Connection[Row], tenant_event_id: str, current_user: Row) -> Row:
    """The booth row (with owner_user_id and brand_name), or 404 / 403."""
    with conn.cursor() as cur:
        booth = fetch_booth_with_owner(cur, tenant_event_id)
    if not booth:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Booth not found.")
    assert_owner(booth["owner_user_id"], current_user, "You do not have permission to manage this booth.")
    return booth


def require_brand_access(conn: Connection[Row], tenant_id: str, current_user: Row) -> Row:
    """The brand row, or 404 / 403."""
    with conn.cursor() as cur:
        brand = fetch_brand(cur, tenant_id)
    if not brand:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BRAND_NOT_FOUND_MESSAGE)
    assert_owner(brand["owner_user_id"], current_user, NOT_BRAND_MANAGER_MESSAGE)
    return brand


def require_own_brand(conn: Connection[Row], tenant_id: str, current_user: Row) -> Row:
    """The caller's own brand, or 404 / 403. Stricter than require_brand_access:
    organizers run booths at their events, not somebody's brand outside them."""
    try:
        brand_id = str(uuid.UUID(tenant_id))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BRAND_NOT_FOUND_MESSAGE) from exc
    with conn.cursor() as cur:
        brand = fetch_brand(cur, brand_id)
    if not brand:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=BRAND_NOT_FOUND_MESSAGE)
    if str(brand["owner_user_id"]) != str(current_user["id"]):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_BRAND_MANAGER_MESSAGE)
    return brand


# ----------------------------------------------------------------------------
# Database errors -> HTTP
# ----------------------------------------------------------------------------
def is_brand_name_taken(exc: pg_errors.UniqueViolation) -> bool:
    return exc.diag.constraint_name == BRAND_NAME_UNIQUE_INDEX


def brand_column_missing(exc: pg_errors.UndefinedColumn) -> HTTPException:
    """503 naming the migration that adds the missing tenants column (007 or 006)."""
    if "social_handle" in str(exc):
        return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_007_MISSING)
    return migration_006_missing()


def migration_014_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_014_MISSING)


def item_column_missing(exc: pg_errors.UndefinedColumn) -> HTTPException:
    """stock_qty -> migration 011; item_type / digital_album_id -> 015; anything else (image_url) -> 004."""
    if "stock_qty" in str(exc):
        return migration_011_missing()
    if "item_type" in str(exc) or "digital_album_id" in str(exc):
        return migration_015_missing()
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_004_MISSING)
