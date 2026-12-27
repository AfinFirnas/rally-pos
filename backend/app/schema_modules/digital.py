"""Phase 17b: photo packs a booth sells and a buyer's My Collection."""

from __future__ import annotations

import re
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, field_validator, model_validator

from .common import IsoDatetime, OptionalStrUUID, PhotoMimeType, StrUUID

ALBUM_TITLE_MAX_LENGTH = 100
ALBUM_DESCRIPTION_MAX_LENGTH = 1000
PHOTO_FILENAME_MAX_LENGTH = 200
MAX_PREVIEW_BYTES = 2_000_000
MAX_PHOTO_DIMENSION = 100_000
MAX_QUOTA_MB = 1_000_000

_EXTENSIONS: dict[str, tuple[str, ...]] = {
    "image/jpeg": (".jpg", ".jpeg"),
    "image/png": (".png",),
    "image/webp": (".webp",),
}


def clean_photo_filename(raw: str, mime_type: str) -> str:
    """A safe download name: no path, no reserved characters, and an extension that fits the image type."""
    name = re.split(r"[\\/]", raw)[-1]
    name = re.sub(r'[\x00-\x1f\x7f<>:"|?*]', "_", name).strip(" .")
    extensions = _EXTENSIONS[mime_type]
    if not name.lower().endswith(extensions):
        name = f"{name or 'photo'}{extensions[0]}"
    stem, _, extension = name.rpartition(".")
    return f"{stem[: PHOTO_FILENAME_MAX_LENGTH - len(extension) - 1] or 'photo'}.{extension}"


def _clean_title(value: str) -> str:
    title = " ".join(value.split())
    if not title:
        raise ValueError("Give the photo pack a title.")
    return title


# ----------------------------------------------------------------------------
# Seller: albums and uploads
# ----------------------------------------------------------------------------
class StorageUsageOut(BaseModel):
    used_bytes: int
    quota_bytes: int
    max_photo_bytes: int
    max_photos_per_album: int


class AlbumOut(BaseModel):
    id: StrUUID
    title: str
    description: str
    cover_photo_id: OptionalStrUUID = None
    cover_preview_url: str | None = None
    photo_count: int
    size_bytes: int
    # Buyers who own the pack right now.
    owner_count: int = 0
    # Names of the menu items that sell it.
    sold_as: list[str] = Field(default_factory=list)
    created_at: IsoDatetime
    updated_at: IsoDatetime


class AlbumPhotoOut(BaseModel):
    id: StrUUID
    filename: str
    mime_type: PhotoMimeType
    width: int
    height: int
    size_bytes: int
    preview_url: str


class AlbumsResponse(BaseModel):
    usage: StorageUsageOut
    albums: list[AlbumOut]


class AlbumDetailResponse(BaseModel):
    usage: StorageUsageOut
    album: AlbumOut
    photos: list[AlbumPhotoOut]


class CreateAlbumRequest(BaseModel):
    title: str = Field(max_length=ALBUM_TITLE_MAX_LENGTH)
    description: str = Field(default="", max_length=ALBUM_DESCRIPTION_MAX_LENGTH)

    @field_validator("title")
    @classmethod
    def _title(cls, v: str) -> str:
        return _clean_title(v)

    @field_validator("description")
    @classmethod
    def _description(cls, v: str) -> str:
        return v.strip()


class UpdateAlbumRequest(BaseModel):
    """Omitted fields stay unchanged."""

    title: str | None = Field(default=None, max_length=ALBUM_TITLE_MAX_LENGTH)
    description: str | None = Field(default=None, max_length=ALBUM_DESCRIPTION_MAX_LENGTH)
    cover_photo_id: UUID | None = None

    @field_validator("title")
    @classmethod
    def _title(cls, v: str | None) -> str | None:
        return None if v is None else _clean_title(v)

    @field_validator("description")
    @classmethod
    def _description(cls, v: str | None) -> str | None:
        return None if v is None else v.strip()


class CreateAlbumPhotoRequest(BaseModel):
    """What the browser is about to upload. Sizes are exact: the upload links only accept them."""

    filename: str = Field(min_length=1, max_length=400)
    mime_type: PhotoMimeType
    master_size_bytes: int = Field(gt=0)
    preview_size_bytes: int = Field(gt=0, le=MAX_PREVIEW_BYTES)
    width: int = Field(gt=0, le=MAX_PHOTO_DIMENSION)
    height: int = Field(gt=0, le=MAX_PHOTO_DIMENSION)

    @model_validator(mode="after")
    def _filename(self) -> "CreateAlbumPhotoRequest":
        self.filename = clean_photo_filename(self.filename, self.mime_type)
        return self


class SignedUploadOut(BaseModel):
    url: str
    method: Literal["PUT"] = "PUT"
    headers: dict[str, str]
    expires_at: IsoDatetime


class PhotoUploadResponse(BaseModel):
    photo_id: StrUUID
    master_upload: SignedUploadOut
    preview_upload: SignedUploadOut


class ReorderPhotosRequest(BaseModel):
    photo_ids: list[UUID] = Field(max_length=1000)


class DeletedResponse(BaseModel):
    ok: bool = True
    id: str


# ----------------------------------------------------------------------------
# Buyer: My Collection
# ----------------------------------------------------------------------------
class UnlockedAlbumOut(BaseModel):
    """A photo pack a sale just unlocked (receipt banner)."""

    album_id: StrUUID
    title: str


class PhotoPackOut(BaseModel):
    album_id: StrUUID
    title: str
    description: str
    brand_name: str
    booth_id: StrUUID
    booth_number: str
    event_id: StrUUID
    event_name: str
    photo_count: int
    total_size_bytes: int
    unlocked_at: IsoDatetime
    cover_photo_id: OptionalStrUUID = None
    cover_preview_url: str | None = None


class PhotoPacksResponse(BaseModel):
    packs: list[PhotoPackOut]


class PhotoPackDetailResponse(BaseModel):
    pack: PhotoPackOut
    photos: list[AlbumPhotoOut]


class SignedPhotoUrlOut(BaseModel):
    url: str
    filename: str
    expires_at: IsoDatetime


# ----------------------------------------------------------------------------
# Organizer: storage overview and quota override
# ----------------------------------------------------------------------------
class BrandStorageOut(BaseModel):
    tenant_id: StrUUID
    brand_name: str
    owner_username: str
    active_booth_numbers: list[str] = Field(default_factory=list)
    album_count: int
    photo_count: int
    used_bytes: int
    # None = the server default.
    storage_quota_mb: int | None = None
    quota_bytes: int


class StorageOverviewResponse(BaseModel):
    used_bytes: int
    # Part of used_bytes. No booth's quota covers them.
    event_banner_count: int
    event_banner_bytes: int
    max_bytes: int
    default_quota_mb: int
    brands: list[BrandStorageOut]


class UpdateStorageQuotaRequest(BaseModel):
    """null goes back to the server default."""

    storage_quota_mb: int | None = Field(ge=0, le=MAX_QUOTA_MB)


class StorageQuotaResponse(BaseModel):
    tenant_id: StrUUID
    storage_quota_mb: int | None = None
    quota_bytes: int
