"""Buyer: My Collection, across every event.

    GET /api/collection/albums                          the caller's unlocked photo packs
    GET /api/collection/albums/{album_id}               one pack with its previews
    GET /api/collection/photos/{photo_id}/preview-url   a fresh preview link
    GET /api/collection/photos/{photo_id}/download-url  a fresh link to the full-size file

Everything here needs an active entitlement (the album's own booth may also
open single photos). Unknown, unpaid and revoked packs all answer the same 403,
so the API never tells whether a pack exists.
"""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from psycopg import Connection, Cursor

from ...database import get_db
from ...identity.dependencies import get_current_user
from ...schemas import PhotoPackDetailResponse, PhotoPacksResponse, SignedPhotoUrlOut
from .. import albums, entitlements
from ..storage import get_storage
from ..views import pack_out, photo_out, photo_url_out

router = APIRouter(prefix="/api/collection", tags=["my collection"])

Row = dict[str, Any]

NOT_IN_COLLECTION_MESSAGE = "This photo pack is not in your collection."


def _forbidden() -> HTTPException:
    return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=NOT_IN_COLLECTION_MESSAGE)


def _uuid_or_403(value: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError as exc:
        raise _forbidden() from exc


def _viewable_photo(cur: Cursor[Row], photo_id: str, current_user: Row) -> Row:
    albums.require_digital_tables(cur)
    cur.execute(
        "SELECT * FROM public.digital_album_photos WHERE id = %s AND uploaded_at IS NOT NULL",
        (_uuid_or_403(photo_id),),
    )
    photo = cur.fetchone()
    if not photo or not entitlements.may_view_album(cur, album_id=photo["album_id"], user_id=current_user["id"]):
        raise _forbidden()
    return photo


@router.get("/albums", response_model=PhotoPacksResponse)
def list_my_photo_packs(
    current_user: Row = Depends(get_current_user),
    conn: Connection[Row] = Depends(get_db),
) -> PhotoPacksResponse:
    with conn.cursor() as cur:
        albums.require_digital_tables(cur)
        packs = entitlements.list_packs(cur, current_user["id"])
    storage = get_storage()
    return PhotoPacksResponse(packs=[pack_out(storage, pack) for pack in packs])


@router.get("/albums/{album_id}", response_model=PhotoPackDetailResponse)
def open_my_photo_pack(
    album_id: str,
    current_user: Row = Depends(get_current_user),
    conn: Connection[Row] = Depends(get_db),
) -> PhotoPackDetailResponse:
    album_uuid = _uuid_or_403(album_id)
    with conn.cursor() as cur:
        albums.require_digital_tables(cur)
        packs = entitlements.list_packs(cur, current_user["id"], album_id=album_uuid)
        if not packs:
            raise _forbidden()
        photos = albums.list_photos(cur, album_uuid)
    storage = get_storage()
    return PhotoPackDetailResponse(
        pack=pack_out(storage, packs[0]), photos=[photo_out(storage, photo) for photo in photos]
    )


@router.get("/photos/{photo_id}/preview-url", response_model=SignedPhotoUrlOut)
def get_preview_url(
    photo_id: str,
    current_user: Row = Depends(get_current_user),
    conn: Connection[Row] = Depends(get_db),
) -> SignedPhotoUrlOut:
    with conn.cursor() as cur:
        photo = _viewable_photo(cur, photo_id, current_user)
    return photo_url_out(get_storage(), photo, download=False)


@router.get("/photos/{photo_id}/download-url", response_model=SignedPhotoUrlOut)
def get_download_url(
    photo_id: str,
    current_user: Row = Depends(get_current_user),
    conn: Connection[Row] = Depends(get_db),
) -> SignedPhotoUrlOut:
    with conn.cursor() as cur:
        photo = _viewable_photo(cur, photo_id, current_user)
    return photo_url_out(get_storage(), photo, download=True)
