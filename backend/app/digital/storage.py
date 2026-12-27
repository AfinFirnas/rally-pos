"""Where photo files live: local disk for development, Cloudflare R2 in production.

Both providers hand out the same thing: a short-lived signed URL the browser
PUTs to or GETs from. The local one points back at this API
(/api/storage/local/...) and is signed with HMAC; the R2 one is a normal
SigV4 presigned URL, so production traffic never touches this server.

Event banners (Phase 26) are the exception: the API makes the file itself with
write() and shows it to everybody with read(), because their address has to
stay the same for as long as the banner is up.

Object keys are always built by object_key() or banner_key(); nothing else
reaches a provider.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import time
import uuid
from collections.abc import AsyncIterator, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import quote, urlencode

import anyio
from fastapi import HTTPException, status

from ..config import StorageSettings, settings

LOCAL_STORAGE_PATH = "/api/storage/local"
EXTENSION_BY_MIME = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
PREVIEW_MIME = "image/webp"

# Enough leading bytes to recognize a JPEG, PNG or WebP file.
SIGNATURE_BYTES = 16

NOT_CONFIGURED_MESSAGE = "Photo storage is not configured on this server: {reason}"
UNAVAILABLE_MESSAGE = "Photo storage is not reachable right now. Please try again."

_KEY_PATTERN = re.compile(r"[a-z0-9][a-z0-9_-]*(?:/[a-z0-9][a-z0-9_-]*)*(?:\.[a-z0-9]{1,8})?")


@dataclass(frozen=True)
class SignedUrl:
    url: str
    expires_at: datetime


@dataclass(frozen=True)
class SignedUpload(SignedUrl):
    """PUT exactly this content type and size to `url` before it expires.

    The link creates a file and never replaces one: once the photo is there,
    a second PUT is answered with 412.
    """

    headers: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class StoredObject:
    size_bytes: int
    signature: bytes  # the first SIGNATURE_BYTES bytes


class ObjectExists(Exception):
    """An upload link was used a second time."""


# Sent with every upload and part of its signature: create, never overwrite.
CREATE_ONLY_HEADERS = {"If-None-Match": "*"}


class StorageProvider(Protocol):
    # How long an upload link may still work after its photo was deleted.
    upload_link_lifetime: timedelta

    def signed_upload(self, key: str, *, content_type: str, size_bytes: int) -> SignedUpload: ...

    def signed_download(self, key: str, *, content_type: str, download_name: str | None = None) -> SignedUrl:
        """Shown inline, or saved as `download_name` when one is given."""
        ...

    def inspect(self, key: str) -> StoredObject | None:
        """Size and leading bytes of a stored object, or None when it is missing."""
        ...

    def write(self, key: str, data: bytes, *, content_type: str) -> None:
        """Store a small file made by this server. The key must be new."""
        ...

    def read(self, key: str) -> bytes | None:
        """A whole small file, or None when it is missing."""
        ...

    def delete(self, keys: Iterable[str]) -> None:
        """Remove objects. Missing ones are fine; raises StorageUnavailable otherwise."""
        ...


class StorageUnavailable(HTTPException):
    def __init__(self, detail: str = UNAVAILABLE_MESSAGE) -> None:
        super().__init__(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=detail)


# ----------------------------------------------------------------------------
# Object keys and file types
# ----------------------------------------------------------------------------
def object_key(*, tenant_id: Any, album_id: Any, photo_id: Any, variant: str, mime_type: str) -> str:
    parts = [str(uuid.UUID(str(value))) for value in (tenant_id, album_id, photo_id)]
    return f"brands/{parts[0]}/albums/{parts[1]}/{parts[2]}/{variant}.{EXTENSION_BY_MIME[mime_type]}"


def banner_key(event_id: Any, banner_id: Any) -> str:
    """The file of one event banner. Always a WebP (events/banner_image.py)."""
    return f"events/{uuid.UUID(str(event_id))}/banner/{uuid.UUID(str(banner_id))}.webp"


def is_valid_key(key: str) -> bool:
    return len(key) <= 512 and _KEY_PATTERN.fullmatch(key) is not None


def signature_matches(signature: bytes, mime_type: str) -> bool:
    """The file really is what its content type says (never trust the browser's label)."""
    if mime_type == "image/jpeg":
        return signature.startswith(b"\xff\xd8\xff")
    if mime_type == "image/png":
        return signature.startswith(b"\x89PNG\r\n\x1a\n")
    if mime_type == "image/webp":
        return signature[:4] == b"RIFF" and signature[8:12] == b"WEBP"
    return False


def content_disposition(download_name: str | None) -> str:
    if not download_name:
        return "inline"
    ascii_name = re.sub(r'[^\x20-\x7e]|["\\%;]', "_", download_name)
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(download_name, safe='')}"


# ----------------------------------------------------------------------------
# Local disk
# ----------------------------------------------------------------------------
class LocalStorageProvider:
    """Files under LOCAL_STORAGE_DIR, reachable only through HMAC-signed URLs of this API."""

    # The PUT route asks the database first, so a deleted photo's link is dead at once.
    upload_link_lifetime = timedelta(0)

    def __init__(self, *, root: Path, signing_key: bytes, ttl_seconds: int) -> None:
        self._root = root
        self._signing_key = signing_key
        self.ttl_seconds = ttl_seconds

    def signed_upload(self, key: str, *, content_type: str, size_bytes: int) -> SignedUpload:
        signed = self._sign("PUT", key, {"type": content_type, "size": str(size_bytes)})
        return SignedUpload(
            url=signed.url, expires_at=signed.expires_at, headers={"Content-Type": content_type, **CREATE_ONLY_HEADERS}
        )

    def signed_download(self, key: str, *, content_type: str, download_name: str | None = None) -> SignedUrl:
        params = {"type": content_type}
        if download_name:
            params["download"] = download_name
        return self._sign("GET", key, params)

    def verify(self, method: str, key: str, params: dict[str, str]) -> bool:
        """Whether this request carries an unexpired signature for exactly this method, key and params."""
        if not is_valid_key(key):
            return False
        claims = {name: value for name, value in params.items() if name != "sig"}
        expected = self._signature(method, key, claims)
        if not hmac.compare_digest(expected.encode(), params.get("sig", "").encode()):
            return False
        expires = claims.get("expires", "")
        return expires.isascii() and expires.isdigit() and int(expires) >= time.time()

    def path_for(self, key: str) -> Path:
        """The file behind a key. Raises ValueError for anything that could leave the storage folder."""
        if not is_valid_key(key):
            raise ValueError("Invalid storage key.")
        root = self._root.resolve()
        path = (root / key).resolve()
        if not path.is_relative_to(root):
            raise ValueError("Invalid storage key.")
        return path

    async def save(self, key: str, chunks: AsyncIterator[bytes], *, size_bytes: int) -> bool:
        """Store an upload of exactly `size_bytes`; False (and nothing stored) for any other size.

        Written next to its final name first, so a broken upload never looks
        finished. Raises ObjectExists instead of replacing a file.
        """
        path = self.path_for(key)
        if path.exists():
            raise ObjectExists(key)
        partial = path.with_name(f"{path.name}.{uuid.uuid4().hex}.part")
        received = 0
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            async with await anyio.open_file(partial, "wb") as handle:
                async for chunk in chunks:
                    received += len(chunk)
                    if received > size_bytes:
                        return False
                    await handle.write(chunk)
            if received != size_bytes:
                return False
            _move_without_replacing(partial, path)
            return True
        except FileExistsError as exc:
            raise ObjectExists(key) from exc
        except OSError as exc:
            raise StorageUnavailable() from exc
        finally:
            partial.unlink(missing_ok=True)

    def inspect(self, key: str) -> StoredObject | None:
        path = self.path_for(key)
        try:
            with path.open("rb") as handle:
                return StoredObject(size_bytes=os.fstat(handle.fileno()).st_size, signature=handle.read(SIGNATURE_BYTES))
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise StorageUnavailable() from exc

    def write(self, key: str, data: bytes, *, content_type: str) -> None:
        path = self.path_for(key)
        partial = path.with_name(f"{path.name}.{uuid.uuid4().hex}.part")
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            partial.write_bytes(data)
            _move_without_replacing(partial, path)
        except OSError as exc:
            raise StorageUnavailable() from exc
        finally:
            partial.unlink(missing_ok=True)

    def read(self, key: str) -> bytes | None:
        try:
            return self.path_for(key).read_bytes()
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise StorageUnavailable() from exc

    def delete(self, keys: Iterable[str]) -> None:
        for key in keys:
            path = self.path_for(key)
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                raise StorageUnavailable() from exc
            self._remove_empty_folders(path.parent)

    def _remove_empty_folders(self, folder: Path) -> None:
        root = self._root.resolve()
        while folder != root and folder.is_relative_to(root):
            try:
                folder.rmdir()
            except OSError:
                return  # not empty, or already gone
            folder = folder.parent

    def _sign(self, method: str, key: str, params: dict[str, str]) -> SignedUrl:
        self.path_for(key)
        expires = int(time.time()) + self.ttl_seconds
        claims = {**params, "expires": str(expires)}
        query = urlencode({**claims, "sig": self._signature(method, key, claims)})
        return SignedUrl(
            url=f"{LOCAL_STORAGE_PATH}/{quote(key)}?{query}",
            expires_at=datetime.fromtimestamp(expires, tz=timezone.utc),
        )

    def _signature(self, method: str, key: str, claims: dict[str, str]) -> str:
        message = "\n".join([method, key, urlencode(sorted(claims.items()))])
        return hmac.new(self._signing_key, message.encode(), hashlib.sha256).hexdigest()


def _move_without_replacing(source: Path, target: Path) -> None:
    """Give a finished file its final name. FileExistsError if that is taken."""
    try:
        os.link(source, target)  # atomic: of two parallel uploads only one wins
    except FileExistsError:
        raise
    except OSError:  # no hard links on this disk (e.g. exFAT)
        if target.exists():
            raise FileExistsError(target) from None
        source.replace(target)


# ----------------------------------------------------------------------------
# Cloudflare R2
# ----------------------------------------------------------------------------
# An upload that began just before its link expired still needs time to finish.
R2_UPLOAD_GRACE = timedelta(minutes=15)


def _is_missing(exc: Any) -> bool:
    """Whether a botocore ClientError only says that the object does not exist."""
    return exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == status.HTTP_404_NOT_FOUND


class R2StorageProvider:
    """Cloudflare R2 through its S3 API. Uploads and downloads go straight to R2.

    The bucket stays private and needs a CORS rule for the web app's origin
    (see backend/README.md).
    """

    def __init__(self, *, client: Any, bucket: str, ttl_seconds: int) -> None:
        self._client = client
        self._bucket = bucket
        self._ttl_seconds = ttl_seconds
        # Presigned links cannot be withdrawn.
        self.upload_link_lifetime = timedelta(seconds=ttl_seconds) + R2_UPLOAD_GRACE

    @classmethod
    def from_settings(cls, storage: StorageSettings) -> "R2StorageProvider":
        required = {
            "R2_ACCOUNT_ID": storage.r2_account_id,
            "R2_ACCESS_KEY_ID": storage.r2_access_key_id,
            "R2_SECRET_ACCESS_KEY": storage.r2_secret_access_key,
            "R2_BUCKET_NAME": storage.r2_bucket_name,
        }
        missing = [name for name, value in required.items() if not value]
        if missing:
            raise StorageUnavailable(NOT_CONFIGURED_MESSAGE.format(reason=f"set {', '.join(missing)}."))
        try:
            # Imported here so local mode never needs boto3.
            import boto3
            from botocore.config import Config
        except ImportError as exc:
            raise StorageUnavailable(NOT_CONFIGURED_MESSAGE.format(reason="install boto3.")) from exc
        client = boto3.client(
            "s3",
            endpoint_url=f"https://{storage.r2_account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=storage.r2_access_key_id,
            aws_secret_access_key=storage.r2_secret_access_key,
            region_name="auto",
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
                # Newer boto3 adds AWS-only checksum parameters to presigned
                # PUTs by default, which a browser upload cannot satisfy.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                connect_timeout=5,
                read_timeout=15,
                retries={"max_attempts": 3, "mode": "standard"},
            ),
        )
        return cls(client=client, bucket=storage.r2_bucket_name, ttl_seconds=storage.signed_url_ttl_seconds)

    def signed_upload(self, key: str, *, content_type: str, size_bytes: int) -> SignedUpload:
        # All three are signed: R2 rejects any other file, and a second one (412).
        params = {"ContentType": content_type, "ContentLength": size_bytes, "IfNoneMatch": "*"}
        signed = self._presign("put_object", key, params)
        return SignedUpload(
            url=signed.url, expires_at=signed.expires_at, headers={"Content-Type": content_type, **CREATE_ONLY_HEADERS}
        )

    def signed_download(self, key: str, *, content_type: str, download_name: str | None = None) -> SignedUrl:
        return self._presign(
            "get_object",
            key,
            {
                "ResponseContentType": content_type,
                "ResponseContentDisposition": content_disposition(download_name),
                "ResponseCacheControl": f"private, max-age={self._ttl_seconds}",
            },
        )

    def inspect(self, key: str) -> StoredObject | None:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            response = self._client.get_object(
                Bucket=self._bucket, Key=key, Range=f"bytes=0-{SIGNATURE_BYTES - 1}"
            )
            signature = response["Body"].read()
        except ClientError as exc:
            if _is_missing(exc):
                return None
            raise StorageUnavailable() from exc
        except BotoCoreError as exc:
            raise StorageUnavailable() from exc
        # "bytes 0-15/123456": the total size is after the slash.
        total = str(response.get("ContentRange", "")).rpartition("/")[2]
        size_bytes = int(total) if total.isdigit() else int(response["ContentLength"])
        return StoredObject(size_bytes=size_bytes, signature=signature)

    def write(self, key: str, data: bytes, *, content_type: str) -> None:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            self._client.put_object(Bucket=self._bucket, Key=key, Body=data, ContentType=content_type)
        except (BotoCoreError, ClientError) as exc:
            raise StorageUnavailable() from exc

    def read(self, key: str) -> bytes | None:
        from botocore.exceptions import BotoCoreError, ClientError

        try:
            return self._client.get_object(Bucket=self._bucket, Key=key)["Body"].read()
        except ClientError as exc:
            if _is_missing(exc):
                return None
            raise StorageUnavailable() from exc
        except BotoCoreError as exc:
            raise StorageUnavailable() from exc

    def delete(self, keys: Iterable[str]) -> None:
        from botocore.exceptions import BotoCoreError, ClientError

        targets = list(keys)
        if not targets:
            return
        try:
            with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
                list(pool.map(lambda key: self._client.delete_object(Bucket=self._bucket, Key=key), targets))
        except (BotoCoreError, ClientError) as exc:
            raise StorageUnavailable() from exc

    def _presign(self, operation: str, key: str, params: dict[str, Any]) -> SignedUrl:
        expires_at = datetime.now(timezone.utc) + timedelta(seconds=self._ttl_seconds)
        url = self._client.generate_presigned_url(
            operation,
            Params={"Bucket": self._bucket, "Key": key, **params},
            ExpiresIn=self._ttl_seconds,
        )
        return SignedUrl(url=url, expires_at=expires_at)


# ----------------------------------------------------------------------------
# Selection
# ----------------------------------------------------------------------------
def storage_settings() -> StorageSettings:
    """The one place the photo pack code reads its limits from."""
    return settings.storage


def _local_signing_key() -> bytes:
    """Separate from the session-token key, so neither signature is valid as the other."""
    return hmac.new(settings.jwt_secret.encode(), b"rallypos-local-storage-v1", hashlib.sha256).digest()


def local_storage() -> LocalStorageProvider | None:
    """The local provider, or None when files live in R2 (its routes then answer 404)."""
    storage = storage_settings()
    if storage.backend != "local":
        return None
    return LocalStorageProvider(
        root=storage.local_dir, signing_key=_local_signing_key(), ttl_seconds=storage.signed_url_ttl_seconds
    )


@lru_cache(maxsize=2)
def _r2_storage(storage: StorageSettings) -> R2StorageProvider:
    return R2StorageProvider.from_settings(storage)


def get_storage() -> StorageProvider:
    storage = storage_settings()
    if storage.backend == "r2":
        return _r2_storage(storage)
    local = local_storage()
    if local is None:
        raise StorageUnavailable(NOT_CONFIGURED_MESSAGE.format(reason='STORAGE_BACKEND must be "local" or "r2".'))
    return local
