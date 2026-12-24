"""Rows -> API models. Every file link is signed here, after the caller's access was checked."""

from __future__ import annotations

from typing import Any

from psycopg import Cursor

from ..config import BYTES_PER_MB
from ..schemas import (
    AlbumOut,
    AlbumPhotoOut,
    PhotoPackOut,
    SignedPhotoUrlOut,
    SignedUploadOut,
    StorageUsageOut,
)
from . import quota
from .storage import PREVIEW_MIME, SignedUpload, StorageProvider, storage_settings

Row = dict[str, Any]


def usage_out(cur: Cursor[Row], brand: Row) -> StorageUsageOut:
    limits = storage_settings()
    return StorageUsageOut(
        used_bytes=quota.brand_used_bytes(cur, brand["id"]),
        quota_bytes=quota.effective_quota_mb(brand) * BYTES_PER_MB,
        max_photo_bytes=limits.max_photo_bytes,
        max_photos_per_album=limits.max_photos_per_album,
    )


def _preview_url(storage: StorageProvider, key: str | None) -> str | None:
    return storage.signed_download(key, content_type=PREVIEW_MIME).url if key else None


def album_out(storage: StorageProvider, row: Row) -> AlbumOut:
    return AlbumOut(
        id=row["id"],
        title=row["title"],
        description=row["description"],
        cover_photo_id=row["shown_cover_id"],
        cover_preview_url=_preview_url(storage, row["cover_key"]),
        photo_count=row["photo_count"],
        size_bytes=row["size_bytes"],
        owner_count=row["owner_count"],
        sold_as=row["sold_as"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def photo_out(storage: StorageProvider, row: Row) -> AlbumPhotoOut:
    return AlbumPhotoOut(
        id=row["id"],
        filename=row["filename"],
        mime_type=row["mime_type"],
        width=row["width"],
        height=row["height"],
        size_bytes=row["master_size_bytes"],
        preview_url=storage.signed_download(row["preview_object_key"], content_type=PREVIEW_MIME).url,
    )


def signed_upload_out(upload: SignedUpload) -> SignedUploadOut:
    return SignedUploadOut(url=upload.url, headers=upload.headers, expires_at=upload.expires_at)


def pack_out(storage: StorageProvider, row: Row) -> PhotoPackOut:
    return PhotoPackOut(
        album_id=row["album_id"],
        title=row["title"],
        description=row["description"],
        brand_name=row["brand_name"],
        booth_id=row["booth_id"],
        booth_number=row["booth_number"],
        event_id=row["event_id"],
        event_name=row["event_name"],
        photo_count=row["photo_count"],
        total_size_bytes=row["total_size_bytes"],
        unlocked_at=row["unlocked_at"],
        cover_photo_id=row["cover_id"],
        cover_preview_url=_preview_url(storage, row["cover_key"]),
    )


def photo_url_out(storage: StorageProvider, photo: Row, *, download: bool) -> SignedPhotoUrlOut:
    if download:
        signed = storage.signed_download(
            photo["master_object_key"], content_type=photo["mime_type"], download_name=photo["filename"]
        )
    else:
        signed = storage.signed_download(photo["preview_object_key"], content_type=PREVIEW_MIME)
    return SignedPhotoUrlOut(url=signed.url, filename=photo["filename"], expires_at=signed.expires_at)
