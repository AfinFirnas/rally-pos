"""SQL for a brand's albums and photos, and the check that a booth is the caller's own."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor

from ..sales.booths_repo import fetch_booth_with_owner, fetch_brand
from .entitlements import digital_tables_present

Row = dict[str, Any]

MIGRATION_015_MISSING = (
    "Digital photo packs are not available yet: apply sql/migrations/015_phase17b_digital_photo_packs.sql."
)
BOOTH_NOT_FOUND_MESSAGE = "Booth not found."
ALBUM_NOT_FOUND_MESSAGE = "Photo pack not found."
PHOTO_NOT_FOUND_MESSAGE = "Photo not found."
NOT_OWN_BOOTH_MESSAGE = "Only the booth's owner can manage its photo packs."


def migration_015_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_015_MISSING)


def not_found(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)


@contextmanager
def write_cursor(conn: Connection[Row]) -> Iterator[Cursor[Row]]:
    """A cursor whose changes are committed before the response goes out.

    get_db commits only after the response was sent, but an upload calls the
    next endpoint right away and has to find the photo it just reserved.
    """
    with conn.cursor() as cur:
        yield cur
    conn.commit()


def uuid_or_404(value: str, detail: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError as exc:
        raise not_found(detail) from exc


def require_digital_tables(cur: Cursor[Row]) -> None:
    if not digital_tables_present(cur):
        raise migration_015_missing()


def require_own_brand(conn: Connection[Row], booth_id: str, current_user: Row) -> tuple[Row, Row]:
    """(booth, brand) of the caller's own booth, or 404 / 403.

    Stricter than require_booth_access: organizers cannot open a cosplayer's
    photos, they only see how much space a booth uses.
    """
    booth_uuid = uuid_or_404(booth_id, BOOTH_NOT_FOUND_MESSAGE)
    with conn.cursor() as cur:
        require_digital_tables(cur)
        booth = fetch_booth_with_owner(cur, booth_uuid)
        if not booth:
            raise not_found(BOOTH_NOT_FOUND_MESSAGE)
        if str(booth["owner_user_id"]) != str(current_user["id"]):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_OWN_BOOTH_MESSAGE)
        brand = fetch_brand(cur, booth["tenant_id"])
    return booth, brand


def lock_album(cur: Cursor[Row], *, tenant_id: Any, album_id: str) -> Row:
    cur.execute(
        "SELECT * FROM public.digital_albums WHERE id = %s AND tenant_id = %s FOR UPDATE",
        (uuid_or_404(album_id, ALBUM_NOT_FOUND_MESSAGE), tenant_id),
    )
    album = cur.fetchone()
    if not album:
        raise not_found(ALBUM_NOT_FOUND_MESSAGE)
    return album


def lock_photo(cur: Cursor[Row], *, album_id: Any, photo_id: str) -> Row:
    cur.execute(
        "SELECT * FROM public.digital_album_photos WHERE id = %s AND album_id = %s FOR UPDATE",
        (uuid_or_404(photo_id, PHOTO_NOT_FOUND_MESSAGE), album_id),
    )
    photo = cur.fetchone()
    if not photo:
        raise not_found(PHOTO_NOT_FOUND_MESSAGE)
    return photo


def list_photos(cur: Cursor[Row], album_id: Any) -> list[Row]:
    """The finished photos of an album, in display order."""
    cur.execute(
        """
        SELECT * FROM public.digital_album_photos
        WHERE album_id = %s AND uploaded_at IS NOT NULL
        ORDER BY sort_order ASC, created_at ASC, id ASC
        """,
        (album_id,),
    )
    return cur.fetchall()


def list_albums(cur: Cursor[Row], tenant_id: Any, *, album_id: Any = None) -> list[Row]:
    """The brand's albums with their size, cover, owners and the menu items that sell them."""
    cur.execute(
        f"""
        SELECT a.*,
               stats.photo_count, stats.size_bytes,
               cover.id AS shown_cover_id, cover.preview_object_key AS cover_key,
               (SELECT COUNT(DISTINCT e.user_id)::INT FROM public.digital_entitlements e
                WHERE e.album_id = a.id AND e.revoked_at IS NULL) AS owner_count,
               COALESCE(
                   (SELECT ARRAY_AGG(i.item_name ORDER BY i.sort_order, i.item_name)
                    FROM public.tenant_items i WHERE i.digital_album_id = a.id),
                   '{{}}'
               ) AS sold_as
        FROM public.digital_albums a
        CROSS JOIN LATERAL (
            SELECT COUNT(*) FILTER (WHERE p.uploaded_at IS NOT NULL)::INT AS photo_count,
                   COALESCE(SUM(p.master_size_bytes + p.preview_size_bytes), 0)::BIGINT AS size_bytes
            FROM public.digital_album_photos p WHERE p.album_id = a.id
        ) stats
        LEFT JOIN LATERAL (
            SELECT p.id, p.preview_object_key
            FROM public.digital_album_photos p
            WHERE p.album_id = a.id AND p.uploaded_at IS NOT NULL
            ORDER BY (p.id = a.cover_photo_id) DESC NULLS LAST, p.sort_order ASC, p.created_at ASC
            LIMIT 1
        ) cover ON TRUE
        WHERE a.tenant_id = %s {"AND a.id = %s" if album_id else ""}
        ORDER BY a.created_at DESC, a.id ASC
        """,
        (tenant_id, album_id) if album_id else (tenant_id,),
    )
    return cur.fetchall()


def album_belongs_to_brand(cur: Cursor[Row], *, album_id: Any, tenant_id: Any) -> bool:
    cur.execute(
        "SELECT 1 AS ok FROM public.digital_albums WHERE id = %s AND tenant_id = %s", (album_id, tenant_id)
    )
    return cur.fetchone() is not None
