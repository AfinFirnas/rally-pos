"""Seller: the photo packs of one's own booth.

    GET    /api/booths/{booth_id}/albums                              packs + storage meter
    POST   /api/booths/{booth_id}/albums
    GET    /api/booths/{booth_id}/albums/{album_id}                   one pack with its photos
    PATCH  /api/booths/{booth_id}/albums/{album_id}                   title, description, cover
    DELETE /api/booths/{booth_id}/albums/{album_id}
    POST   /api/booths/{booth_id}/albums/{album_id}/photos            reserve space, get upload links
    PUT    /api/booths/{booth_id}/albums/{album_id}/photos/order
    POST   /api/booths/{booth_id}/albums/{album_id}/photos/{photo_id}/complete
    DELETE /api/booths/{booth_id}/albums/{album_id}/photos/{photo_id}

Packs belong to the brand, so every booth of the brand sees the same ones.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, status
from psycopg import Connection, Cursor

from ...database import get_db
from ...identity.dependencies import require_booth
from ...schemas import (
    AlbumDetailResponse,
    AlbumsResponse,
    CreateAlbumPhotoRequest,
    CreateAlbumRequest,
    DeletedResponse,
    PhotoUploadResponse,
    ReorderPhotosRequest,
    UpdateAlbumRequest,
)
from .. import albums, uploads
from ..albums import require_own_brand
from ..storage import get_storage
from ..views import album_out, photo_out, signed_upload_out, usage_out

router = APIRouter(prefix="/api/booths/{booth_id}/albums", tags=["photo packs"])

Row = dict[str, Any]


def _detail(cur: Cursor[Row], brand: Row, album_id: Any) -> AlbumDetailResponse:
    storage = get_storage()
    rows = albums.list_albums(cur, brand["id"], album_id=album_id)
    if not rows:
        raise albums.not_found(albums.ALBUM_NOT_FOUND_MESSAGE)
    return AlbumDetailResponse(
        usage=usage_out(cur, brand),
        album=album_out(storage, rows[0]),
        photos=[photo_out(storage, photo) for photo in albums.list_photos(cur, album_id)],
    )


@router.get("", response_model=AlbumsResponse)
def list_booth_albums(
    booth_id: str,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumsResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    storage = get_storage()
    with conn.cursor() as cur:
        return AlbumsResponse(
            usage=usage_out(cur, brand),
            albums=[album_out(storage, row) for row in albums.list_albums(cur, brand["id"])],
        )


@router.post("", response_model=AlbumDetailResponse, status_code=status.HTTP_201_CREATED)
def create_album(
    booth_id: str,
    payload: CreateAlbumRequest,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumDetailResponse:
    booth, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        cur.execute(
            """
            INSERT INTO public.digital_albums (tenant_id, booth_id, title, description)
            VALUES (%s, %s, %s, %s) RETURNING id
            """,
            (brand["id"], booth["id"], payload.title, payload.description),
        )
        return _detail(cur, brand, cur.fetchone()["id"])


@router.get("/{album_id}", response_model=AlbumDetailResponse)
def get_album(
    booth_id: str,
    album_id: str,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumDetailResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    with conn.cursor() as cur:
        return _detail(cur, brand, albums.uuid_or_404(album_id, albums.ALBUM_NOT_FOUND_MESSAGE))


@router.patch("/{album_id}", response_model=AlbumDetailResponse)
def update_album(
    booth_id: str,
    album_id: str,
    payload: UpdateAlbumRequest,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumDetailResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        album = albums.lock_album(cur, tenant_id=brand["id"], album_id=album_id)
        cover_photo_id = album["cover_photo_id"]
        if payload.cover_photo_id is not None:
            cover = albums.lock_photo(cur, album_id=album["id"], photo_id=str(payload.cover_photo_id))
            if cover["uploaded_at"] is None:
                raise albums.not_found(albums.PHOTO_NOT_FOUND_MESSAGE)
            cover_photo_id = cover["id"]
        cur.execute(
            """
            UPDATE public.digital_albums SET title = %s, description = %s, cover_photo_id = %s
            WHERE id = %s
            """,
            (
                payload.title if payload.title is not None else album["title"],
                payload.description if payload.description is not None else album["description"],
                cover_photo_id,
                album["id"],
            ),
        )
        return _detail(cur, brand, album["id"])


@router.delete("/{album_id}", response_model=DeletedResponse)
def delete_album(
    booth_id: str,
    album_id: str,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> DeletedResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        deleted_id = uploads.delete_album(cur, get_storage(), tenant_id=brand["id"], album_id=album_id)
    return DeletedResponse(id=deleted_id)


@router.post("/{album_id}/photos", response_model=PhotoUploadResponse, status_code=status.HTTP_201_CREATED)
def start_photo_upload(
    booth_id: str,
    album_id: str,
    payload: CreateAlbumPhotoRequest,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> PhotoUploadResponse:
    """413 over the per-photo size · 409 album or booth full · 507 all of RallyPOS is full.

    PUT both files to the returned links (with exactly their headers), then
    call .../complete. Until then the photo is invisible but its space is booked.
    """
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        photo, master, preview = uploads.reserve_photo(
            cur, get_storage(), brand=brand, album_id=album_id, payload=payload
        )
    return PhotoUploadResponse(
        photo_id=photo["id"],
        master_upload=signed_upload_out(master),
        preview_upload=signed_upload_out(preview),
    )


@router.put("/{album_id}/photos/order", response_model=AlbumDetailResponse)
def reorder_photos(
    booth_id: str,
    album_id: str,
    payload: ReorderPhotosRequest,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumDetailResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        album = uploads.reorder_photos(
            cur, tenant_id=brand["id"], album_id=album_id, photo_ids=[str(i) for i in payload.photo_ids]
        )
        return _detail(cur, brand, album["id"])


@router.post("/{album_id}/photos/{photo_id}/complete", response_model=AlbumDetailResponse)
def complete_photo_upload(
    booth_id: str,
    album_id: str,
    photo_id: str,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> AlbumDetailResponse:
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        photo = uploads.confirm_photo(
            cur, get_storage(), tenant_id=brand["id"], album_id=album_id, photo_id=photo_id
        )
        return _detail(cur, brand, photo["album_id"])


@router.delete("/{album_id}/photos/{photo_id}", response_model=DeletedResponse)
def delete_photo(
    booth_id: str,
    album_id: str,
    photo_id: str,
    current_user: Row = Depends(require_booth),
    conn: Connection[Row] = Depends(get_db),
) -> DeletedResponse:
    """Also cancels an upload that has not finished."""
    _, brand = require_own_brand(conn, booth_id, current_user)
    with albums.write_cursor(conn) as cur:
        deleted_id = uploads.delete_photo(
            cur, get_storage(), tenant_id=brand["id"], album_id=album_id, photo_id=photo_id
        )
    return DeletedResponse(id=deleted_id)
