"""Upload limits for photo packs, checked before any upload link is issued.

    per photo   MAX_PHOTO_UPLOAD_MB
    per album   MAX_PHOTOS_PER_ALBUM
    per booth   tenants.storage_quota_mb, else DEFAULT_BOOTH_QUOTA_MB
    global      MAX_STORAGE_BYTES (keeps production inside R2's free tier)

Usage is the sum of master + preview bytes in digital_album_photos, including
uploads that are still running, so parallel uploads cannot overshoot a limit.
Deleted photos whose upload link still works count as well (uploads.py), and
event banners count toward the global limit, but toward no booth's.
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..config import BYTES_PER_MB
from .storage import storage_settings

Row = dict[str, Any]

# pg_advisory_xact_lock key: one upload reservation is checked at a time.
_RESERVATION_LOCK_KEY = 1_015_001

_BYTES_SUM = "COALESCE(SUM(p.master_size_bytes + p.preview_size_bytes), 0)::BIGINT"

GLOBAL_FULL_MESSAGE = "RallyPOS photo storage is full right now, so no new photos can be uploaded. Ask the event organizer."


def format_mb(size_bytes: int) -> str:
    return f"{size_bytes / BYTES_PER_MB:,.1f} MB"


def photo_too_large_message(max_mb: int) -> str:
    return f"Photos can be up to {max_mb} MB each."


def album_full_message(max_photos: int) -> str:
    return f"An album can hold up to {max_photos} photos."


def booth_full_message(*, left_bytes: int, quota_bytes: int) -> str:
    return (
        f"This photo does not fit in your booth's storage: {format_mb(max(0, left_bytes))} left "
        f"of {format_mb(quota_bytes)}. Delete photos you no longer sell, or ask the organizer for more space."
    )


def tracks_deleted_files(cur: Cursor[Row]) -> bool:
    """False until migration 016 is applied."""
    cur.execute("SELECT to_regclass('public.deleted_photo_files') IS NOT NULL AS ok")
    return bool(cur.fetchone()["ok"])


def _deleted_bytes(cur: Cursor[Row], tenant_id: Any = None) -> int:
    if not tracks_deleted_files(cur):
        return 0
    cur.execute(
        """
        SELECT COALESCE(SUM(size_bytes), 0)::BIGINT AS used FROM public.deleted_photo_files
        WHERE %(tenant)s::UUID IS NULL OR tenant_id = %(tenant)s
        """,
        {"tenant": tenant_id},
    )
    return int(cur.fetchone()["used"])


def effective_quota_mb(brand: Row) -> int:
    override = brand.get("storage_quota_mb")
    return int(override) if override is not None else storage_settings().default_booth_quota_mb


def brand_used_bytes(cur: Cursor[Row], tenant_id: Any) -> int:
    cur.execute(
        f"""
        SELECT {_BYTES_SUM} AS used
        FROM public.digital_album_photos p
        JOIN public.digital_albums a ON a.id = p.album_id
        WHERE a.tenant_id = %s
        """,
        (tenant_id,),
    )
    return int(cur.fetchone()["used"]) + _deleted_bytes(cur, tenant_id)


def banner_usage(cur: Cursor[Row]) -> tuple[int, int]:
    """(how many events have a banner, bytes of all of them).

    Read via to_jsonb(e): databases without migration 022 have no such column.
    """
    cur.execute(
        """
        SELECT COUNT(size)::INT AS banners, COALESCE(SUM(size), 0)::BIGINT AS used
        FROM (SELECT (to_jsonb(e) ->> 'banner_size_bytes')::BIGINT AS size FROM public.events e) sizes
        """
    )
    row = cur.fetchone()
    return int(row["banners"]), int(row["used"])


def total_used_bytes(cur: Cursor[Row]) -> int:
    cur.execute(f"SELECT {_BYTES_SUM} AS used FROM public.digital_album_photos p")
    return int(cur.fetchone()["used"]) + _deleted_bytes(cur) + banner_usage(cur)[1]


def lock_reservations(cur: Cursor[Row]) -> None:
    """Serialize quota checks until the caller's transaction ends."""
    cur.execute("SELECT pg_advisory_xact_lock(%s)", (_RESERVATION_LOCK_KEY,))


def check_new_photo(cur: Cursor[Row], *, brand: Row, album_id: Any, master_bytes: int, preview_bytes: int) -> None:
    """Raise when one more photo of this size breaks a limit. Call after lock_reservations()."""
    limits = storage_settings()
    if master_bytes > limits.max_photo_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=photo_too_large_message(limits.max_photo_upload_mb),
        )

    cur.execute("SELECT COUNT(*)::INT AS cnt FROM public.digital_album_photos WHERE album_id = %s", (album_id,))
    if int(cur.fetchone()["cnt"]) >= limits.max_photos_per_album:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=album_full_message(limits.max_photos_per_album)
        )

    needed = master_bytes + preview_bytes
    quota_bytes = effective_quota_mb(brand) * BYTES_PER_MB
    left_bytes = quota_bytes - brand_used_bytes(cur, brand["id"])
    if needed > left_bytes:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=booth_full_message(left_bytes=left_bytes, quota_bytes=quota_bytes),
        )

    if total_used_bytes(cur) + needed > limits.max_storage_bytes:
        raise HTTPException(status_code=status.HTTP_507_INSUFFICIENT_STORAGE, detail=GLOBAL_FULL_MESSAGE)


def storage_by_brand(cur: Cursor[Row]) -> list[Row]:
    """Every brand with its usage, biggest first (organizer view)."""
    cur.execute(
        f"""
        SELECT t.id AS tenant_id, t.brand_name, t.storage_quota_mb, u.username AS owner_username,
               {_BYTES_SUM} AS used_bytes,
               COUNT(DISTINCT a.id)::INT AS album_count,
               COUNT(p.id)::INT AS photo_count,
               COALESCE(
                   (SELECT ARRAY_AGG(DISTINCT te.booth_number ORDER BY te.booth_number)
                    FROM public.tenant_events te
                    JOIN public.events e ON e.id = te.event_id AND e.status = 'active'
                    WHERE te.tenant_id = t.id),
                   '{{}}'
               ) AS active_booth_numbers
        FROM public.tenants t
        JOIN public.users u ON u.id = t.owner_user_id
        LEFT JOIN public.digital_albums a ON a.tenant_id = t.id
        LEFT JOIN public.digital_album_photos p ON p.album_id = a.id
        GROUP BY t.id, u.username
        ORDER BY used_bytes DESC, LOWER(t.brand_name) ASC
        """
    )
    return cur.fetchall()
