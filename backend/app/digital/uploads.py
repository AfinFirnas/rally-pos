"""Photo uploads and deletions.

reserve_photo    checks every limit, books the space and hands out two signed
                 PUT links (master + preview)
confirm_photo    after the browser uploaded both files: they must exist, have
                 exactly the announced size and really be images
delete_photo / delete_album
                 remove the row and both files, which frees the quota

The row exists from the reservation on, so the database never counts less than
what is stored. An upload that is not confirmed gives its space back after
RESERVATION_TTL, at the next upload anywhere.

An upload link works only for a photo that is waiting for its file. R2 cannot
withdraw a link early, so files deleted while theirs still works are listed in
deleted_photo_files: they keep counting, and are removed once more after that.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import HTTPException, status
from psycopg import Cursor

from ..database import pool
from ..schemas import CreateAlbumPhotoRequest
from . import albums, quota
from .storage import (
    PREVIEW_MIME,
    SignedUpload,
    StorageProvider,
    StorageUnavailable,
    object_key,
    signature_matches,
)

logger = logging.getLogger(__name__)

Row = dict[str, Any]

RESERVATION_TTL = timedelta(hours=2)
UPLOAD_MISSING_MESSAGE = "The upload did not finish. Please try this photo again."
UPLOAD_MISMATCH_MESSAGE = "The uploaded file does not match this photo. Please try again."
NOT_AN_IMAGE_MESSAGE = "Only JPG, PNG and WebP photos can be uploaded."
ALBUM_CLAIM_PENDING_MESSAGE = (
    "A buyer can still claim this photo pack with a Claim QR. Try again in a few minutes."
)
REORDER_MISMATCH_MESSAGE = "This album changed in the meantime. Refresh and reorder again."


def album_owned_message(owner_count: int) -> str:
    people = "1 buyer owns" if owner_count == 1 else f"{owner_count} buyers own"
    return f"{people} this photo pack, so it cannot be deleted. You can still stop selling it."


def photo_owned_message(owner_count: int) -> str:
    people = "1 buyer owns" if owner_count == 1 else f"{owner_count} buyers own"
    return f"{people} this photo pack, so its photos cannot be deleted."


def album_on_menu_message(item_name: str) -> str:
    return f'"{item_name}" still sells this photo pack. Change or delete that menu item first.'


def _file_keys(photo: Row) -> list[str]:
    return [photo["master_object_key"], photo["preview_object_key"]]


def _delete_files(cur: Cursor[Row], storage: StorageProvider, photos: list[Row], *, tenant_id: Any) -> None:
    """Remove both files of each photo, after its row is gone."""
    issued_after = datetime.now(timezone.utc) - storage.upload_link_lifetime
    exposed = [photo for photo in photos if photo["created_at"] > issued_after]
    if exposed and storage.upload_link_lifetime and quota.tracks_deleted_files(cur):
        cur.executemany(
            """
            INSERT INTO public.deleted_photo_files (object_key, tenant_id, size_bytes, purge_after)
            VALUES (%s, %s, %s, %s) ON CONFLICT (object_key) DO NOTHING
            """,
            [
                (photo[f"{variant}_object_key"], tenant_id, photo[f"{variant}_size_bytes"],
                 photo["created_at"] + storage.upload_link_lifetime)
                for photo in exposed
                for variant in ("master", "preview")
            ],
        )
    storage.delete([key for photo in photos for key in _file_keys(photo)])


def is_awaiting_upload(key: str) -> bool:
    """Whether `key` belongs to a reserved photo that is not finished yet."""
    with pool.connection() as conn, conn.cursor() as cur:
        cur.execute(
            """
            SELECT 1 FROM public.digital_album_photos
            WHERE uploaded_at IS NULL AND (master_object_key = %(key)s OR preview_object_key = %(key)s)
            """,
            {"key": key},
        )
        return cur.fetchone() is not None


def reserve_photo(
    cur: Cursor[Row], storage: StorageProvider, *, brand: Row, album_id: str, payload: CreateAlbumPhotoRequest
) -> tuple[Row, SignedUpload, SignedUpload]:
    """Book space for one photo. Returns (photo row, master upload, preview upload)."""
    quota.lock_reservations(cur)
    album = albums.lock_album(cur, tenant_id=brand["id"], album_id=album_id)
    _release_abandoned_uploads(cur, storage)
    purge_deleted_files(cur, storage)
    quota.check_new_photo(
        cur,
        brand=brand,
        album_id=album["id"],
        master_bytes=payload.master_size_bytes,
        preview_bytes=payload.preview_size_bytes,
    )

    photo_id = str(uuid.uuid4())
    master_key, preview_key = (
        object_key(
            tenant_id=brand["id"], album_id=album["id"], photo_id=photo_id, variant=variant, mime_type=mime_type
        )
        for variant, mime_type in (("master", payload.mime_type), ("preview", PREVIEW_MIME))
    )
    master = storage.signed_upload(master_key, content_type=payload.mime_type, size_bytes=payload.master_size_bytes)
    preview = storage.signed_upload(preview_key, content_type=PREVIEW_MIME, size_bytes=payload.preview_size_bytes)
    cur.execute(
        """
        INSERT INTO public.digital_album_photos (
            id, album_id, filename, mime_type, master_object_key, preview_object_key,
            master_size_bytes, preview_size_bytes, width, height, sort_order
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM public.digital_album_photos WHERE album_id = %s))
        RETURNING *
        """,
        (
            photo_id,
            album["id"],
            payload.filename,
            payload.mime_type,
            master_key,
            preview_key,
            payload.master_size_bytes,
            payload.preview_size_bytes,
            payload.width,
            payload.height,
            album["id"],
        ),
    )
    return cur.fetchone(), master, preview


def check_uploaded_files(storage: StorageProvider, photo: Row) -> None:
    """422 unless both files arrived complete and are the image types they claim to be."""
    expected = (
        (photo["master_object_key"], int(photo["master_size_bytes"]), photo["mime_type"]),
        (photo["preview_object_key"], int(photo["preview_size_bytes"]), PREVIEW_MIME),
    )
    for key, size_bytes, mime_type in expected:
        stored = storage.inspect(key)
        if stored is None:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=UPLOAD_MISSING_MESSAGE)
        if stored.size_bytes != size_bytes:
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=UPLOAD_MISMATCH_MESSAGE)
        if not signature_matches(stored.signature, mime_type):
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=NOT_AN_IMAGE_MESSAGE)


def confirm_photo(cur: Cursor[Row], storage: StorageProvider, *, tenant_id: Any, album_id: str, photo_id: str) -> Row:
    """Publish an uploaded photo. Confirming it twice is fine."""
    album = albums.lock_album(cur, tenant_id=tenant_id, album_id=album_id)
    photo = albums.lock_photo(cur, album_id=album["id"], photo_id=photo_id)
    if photo["uploaded_at"] is not None:
        return photo
    check_uploaded_files(storage, photo)
    cur.execute(
        "UPDATE public.digital_album_photos SET uploaded_at = NOW() WHERE id = %s RETURNING *", (photo["id"],)
    )
    return cur.fetchone()


def delete_photo(cur: Cursor[Row], storage: StorageProvider, *, tenant_id: Any, album_id: str, photo_id: str) -> str:
    """Remove one photo and both of its files. A storage failure rolls the row back.

    A finished photo of a pack that somebody paid for stays; stop selling the
    pack instead. An upload that never finished can always be cancelled.
    """
    album = albums.lock_album(cur, tenant_id=tenant_id, album_id=album_id)
    photo = albums.lock_photo(cur, album_id=album["id"], photo_id=photo_id)
    if photo["uploaded_at"] is not None:
        summary = albums.list_albums(cur, tenant_id, album_id=album["id"])[0]
        if summary["owner_count"]:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT, detail=photo_owned_message(int(summary["owner_count"]))
            )
        if _has_open_claim(cur, album["id"]):
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=ALBUM_CLAIM_PENDING_MESSAGE)
    cur.execute("DELETE FROM public.digital_album_photos WHERE id = %s", (photo["id"],))
    _delete_files(cur, storage, [photo], tenant_id=tenant_id)
    return str(photo["id"])


def delete_album(cur: Cursor[Row], storage: StorageProvider, *, tenant_id: Any, album_id: str) -> str:
    """Remove an album nobody bought and no menu item sells."""
    album = albums.lock_album(cur, tenant_id=tenant_id, album_id=album_id)
    summary = albums.list_albums(cur, tenant_id, album_id=album["id"])[0]
    if summary["sold_as"]:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=album_on_menu_message(str(summary["sold_as"][0]))
        )
    if summary["owner_count"]:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=album_owned_message(int(summary["owner_count"]))
        )
    if _has_open_claim(cur, album["id"]):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=ALBUM_CLAIM_PENDING_MESSAGE)
    cur.execute("DELETE FROM public.digital_album_photos WHERE album_id = %s RETURNING *", (album["id"],))
    photos = cur.fetchall()
    cur.execute("DELETE FROM public.digital_albums WHERE id = %s", (album["id"],))
    _delete_files(cur, storage, photos, tenant_id=tenant_id)
    return str(album["id"])


def _has_open_claim(cur: Cursor[Row], album_id: Any) -> bool:
    """A paid walk-up sale of this pack that nobody has claimed yet."""
    cur.execute(
        """
        SELECT 1 AS ok
        FROM public.transaction_items ti
        JOIN public.transactions tx ON tx.id = ti.transaction_id
        WHERE ti.digital_album_id = %s
          AND tx.participant_id IS NULL AND tx.status = 'completed' AND tx.claim_expires_at > NOW()
        LIMIT 1
        """,
        (album_id,),
    )
    return cur.fetchone() is not None


def reorder_photos(cur: Cursor[Row], *, tenant_id: Any, album_id: str, photo_ids: list[str]) -> Row:
    """Store a new order. `photo_ids` must name every finished photo exactly once."""
    album = albums.lock_album(cur, tenant_id=tenant_id, album_id=album_id)
    current = {str(photo["id"]) for photo in albums.list_photos(cur, album["id"])}
    if len(photo_ids) != len(current) or set(photo_ids) != current:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=REORDER_MISMATCH_MESSAGE)
    cur.execute(
        """
        UPDATE public.digital_album_photos p
        SET sort_order = wanted.position
        FROM UNNEST(%s::UUID[]) WITH ORDINALITY AS wanted(id, position)
        WHERE p.id = wanted.id
        """,
        (photo_ids,),
    )
    return album


def purge_deleted_files(cur: Cursor[Row], storage: StorageProvider) -> None:
    """Remove files deleted earlier once more, now that no link can bring them back.

    Also how a replaced event banner goes away (events/banner.py).
    """
    if not quota.tracks_deleted_files(cur):
        return
    cur.execute(
        "SELECT object_key FROM public.deleted_photo_files WHERE purge_after < NOW() FOR UPDATE SKIP LOCKED LIMIT 200"
    )
    keys = [row["object_key"] for row in cur.fetchall()]
    if not keys:
        return
    try:
        storage.delete(keys)
    except StorageUnavailable:
        logger.warning("Could not purge %d deleted files; trying again at the next upload.", len(keys))
        return
    cur.execute("DELETE FROM public.deleted_photo_files WHERE object_key = ANY(%s)", (keys,))


def _release_abandoned_uploads(cur: Cursor[Row], storage: StorageProvider) -> None:
    """Give back space reserved by uploads that never finished.

    SKIP LOCKED leaves alone a photo that is being confirmed right now. If the
    files cannot be removed the rows stay (and keep counting) until next time.
    """
    cur.execute(
        """
        SELECT id, master_object_key, preview_object_key FROM public.digital_album_photos
        WHERE uploaded_at IS NULL AND created_at < %s
        FOR UPDATE SKIP LOCKED
        """,
        (datetime.now(timezone.utc) - RESERVATION_TTL,),
    )
    abandoned = cur.fetchall()
    if not abandoned:
        return
    try:
        storage.delete([key for photo in abandoned for key in _file_keys(photo)])
    except StorageUnavailable:
        logger.warning("Could not remove %d abandoned photo uploads; keeping their reservation.", len(abandoned))
        return
    cur.execute(
        "DELETE FROM public.digital_album_photos WHERE id = ANY(%s::UUID[])", ([str(p["id"]) for p in abandoned],)
    )
