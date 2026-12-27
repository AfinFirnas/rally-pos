"""Event banners (Phase 26): the poster an organizer uploads for an event.

The files live in the photo storage (digital/storage.py), one per event, under a
new name for every upload. The address of a banner therefore never shows another
picture and may be cached forever. It works for everybody who has it: the landing
page shows banners to people without a session.

A replaced or removed file is listed in deleted_photo_files in the same
transaction, then deleted. If the storage is not reachable just then, the next
banner or photo upload deletes it.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Connection, Cursor

from ..digital import quota
from ..digital.storage import StorageProvider, StorageUnavailable, banner_key, get_storage, storage_settings
from ..digital.uploads import purge_deleted_files
from .repo import require_event

logger = logging.getLogger(__name__)

Row = dict[str, Any]

BANNER_MIME = "image/webp"
MIGRATION_022_MISSING = (
    "Event banners are not available yet: apply sql/migrations/022_phase26_event_banner.sql."
)
STORAGE_FULL_MESSAGE = "The photo storage is full, so this banner was not saved. See Organizer Console → Storage."


def banner_url(event: Row) -> str | None:
    """Where everybody can load the event's banner, or None."""
    key = event.get("banner_storage_key")
    if not key:
        return None
    return f"/api/events/{event['id']}/banner/{key.rpartition('/')[2]}"


def read_banner(event_id: str, file_name: str) -> bytes | None:
    """The file behind a banner_url. Asks the storage only, so it costs no database connection."""
    try:
        key = banner_key(event_id, file_name.removesuffix(".webp"))
    except ValueError:
        return None
    # A UUID can be spelled in several ways; only the one we hand out counts.
    if key != f"events/{event_id}/banner/{file_name}":
        return None
    return get_storage().read(key)


def save_banner(conn: Connection[Row], event_id: str, banner: bytes) -> Row:
    """Store a finished banner (banner_image.py), replacing the event's current one."""
    storage = get_storage()
    with conn.cursor() as cur:
        event = _require_banner_columns(require_event(cur, event_id))
        # Not locked against uploads running right now: a banner is small, and
        # MAX_STORAGE_BYTES leaves far more room than that.
        used_bytes = quota.total_used_bytes(cur) - (event["banner_size_bytes"] or 0)
        if used_bytes + len(banner) > storage_settings().max_storage_bytes:
            raise HTTPException(status_code=status.HTTP_507_INSUFFICIENT_STORAGE, detail=STORAGE_FULL_MESSAGE)

    # The file first, before any row is locked: sales at the event must not wait for the storage.
    key = banner_key(event["id"], uuid.uuid4())
    storage.write(key, banner, content_type=BANNER_MIME)
    try:
        with conn.cursor() as cur:
            event = _set_banner(cur, event_id, key=key, size_bytes=len(banner))
        conn.commit()
    except BaseException:
        _discard(storage, key)
        raise
    _delete_replaced_file(conn, storage)
    return event


def remove_banner(conn: Connection[Row], event_id: str) -> Row:
    """Back to the drawn artwork. Removing a banner that is not there is fine."""
    with conn.cursor() as cur:
        event = _require_banner_columns(require_event(cur, event_id))
        if event["banner_storage_key"] is None:
            return event
        event = _set_banner(cur, event_id, key=None, size_bytes=None)
    conn.commit()
    _delete_replaced_file(conn, get_storage())
    return event


def _require_banner_columns(event: Row) -> Row:
    if "banner_storage_key" not in event:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_022_MISSING)
    return event


def _set_banner(cur: Cursor[Row], event_id: str, *, key: str | None, size_bytes: int | None) -> Row:
    now = datetime.now(timezone.utc)
    # NO KEY: a sale at this event only needs the row to exist, and goes on.
    cur.execute(
        "SELECT banner_storage_key, banner_size_bytes FROM public.events WHERE id = %s FOR NO KEY UPDATE", (event_id,)
    )
    previous = cur.fetchone()
    if previous and previous["banner_storage_key"]:
        cur.execute(
            """
            INSERT INTO public.deleted_photo_files (object_key, size_bytes, purge_after)
            VALUES (%s, %s, NOW()) ON CONFLICT (object_key) DO NOTHING
            """,
            (previous["banner_storage_key"], previous["banner_size_bytes"]),
        )
    cur.execute(
        """
        UPDATE public.events
        SET banner_storage_key = %s, banner_size_bytes = %s, banner_updated_at = %s, updated_at = %s
        WHERE id = %s
        RETURNING *
        """,
        (key, size_bytes, now if key else None, now, event_id),
    )
    return cur.fetchone()


def _delete_replaced_file(conn: Connection[Row], storage: StorageProvider) -> None:
    with conn.cursor() as cur:
        purge_deleted_files(cur, storage)
    conn.commit()


def _discard(storage: StorageProvider, key: str) -> None:
    try:
        storage.delete([key])
    except StorageUnavailable:
        logger.warning("Could not remove the unused banner file %s.", key)
