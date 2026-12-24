"""Phase 17b: photo storage providers and signed links (no database needed)."""

from __future__ import annotations

import dataclasses
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.digital import storage
from app.digital.routes import local_files
from app.main import app
from app.schema_modules.digital import CreateAlbumPhotoRequest, clean_photo_filename

JPEG = b"\xff\xd8\xff\xe0" + b"j" * 60
WEBP = b"RIFF\x40\x00\x00\x00WEBPVP8 " + b"w" * 60


def new_key(variant: str = "master", mime_type: str = "image/jpeg") -> str:
    return storage.object_key(
        tenant_id=uuid.uuid4(), album_id=uuid.uuid4(), photo_id=uuid.uuid4(), variant=variant, mime_type=mime_type
    )


class LocalStorageTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name) / "packs"
        self.use_storage(backend="local", local_dir=self.root)
        self.client = TestClient(app)
        self.provider = storage.local_storage()
        # Which photos still wait for their file is the database's answer.
        self.awaiting = mock.patch.object(local_files, "is_awaiting_upload", return_value=True).start()
        self.addCleanup(mock.patch.stopall)

    def use_storage(self, **changes) -> None:
        settings = dataclasses.replace(
            storage.settings, storage=dataclasses.replace(storage.settings.storage, **changes)
        )
        patcher = mock.patch.object(storage, "settings", settings)
        patcher.start()
        self.addCleanup(patcher.stop)

    def upload(self, key: str, body: bytes, content_type: str = "image/jpeg"):
        signed = self.provider.signed_upload(key, content_type=content_type, size_bytes=len(body))
        return self.client.put(signed.url, content=body, headers=signed.headers)

    def test_upload_then_download_through_signed_urls(self) -> None:
        key = new_key()
        self.assertEqual(self.upload(key, JPEG).status_code, 200)
        self.assertEqual(self.provider.inspect(key), storage.StoredObject(len(JPEG), JPEG[: storage.SIGNATURE_BYTES]))

        inline = self.client.get(self.provider.signed_download(key, content_type="image/jpeg").url)
        self.assertEqual((inline.status_code, inline.content), (200, JPEG))
        self.assertEqual(inline.headers["content-type"], "image/jpeg")
        self.assertEqual(inline.headers["content-disposition"], "inline")
        self.assertEqual(inline.headers["x-content-type-options"], "nosniff")
        self.assertIn("private", inline.headers["cache-control"])

        named = self.provider.signed_download(key, content_type="image/jpeg", download_name='Föx "1".jpg')
        self.assertEqual(
            self.client.get(named.url).headers["content-disposition"],
            "attachment; filename=\"F_x _1_.jpg\"; filename*=UTF-8''F%C3%B6x%20%221%22.jpg",
        )

    def test_links_live_five_minutes_and_then_answer_403(self) -> None:
        self.assertEqual(storage.storage_settings().signed_url_ttl_seconds, 300)
        key = new_key()
        now = 1_800_000_000
        with mock.patch.object(storage.time, "time", return_value=now):
            self.upload(key, JPEG)
            download = self.provider.signed_download(key, content_type="image/jpeg").url
            upload = self.provider.signed_upload(key, content_type="image/jpeg", size_bytes=len(JPEG))
        self.assertEqual(parse_qs(urlsplit(download).query)["expires"], [str(now + 300)])
        with mock.patch.object(storage.time, "time", return_value=now + 299):
            self.assertEqual(self.client.get(download).status_code, 200)
        with mock.patch.object(storage.time, "time", return_value=now + 301):
            self.assertEqual(self.client.get(download).status_code, 403)
            self.assertEqual(self.client.put(upload.url, content=JPEG, headers=upload.headers).status_code, 403)

    def test_a_signature_only_fits_its_own_link(self) -> None:
        key, other = new_key(), new_key()
        self.upload(key, JPEG)
        self.upload(other, JPEG)
        url = self.provider.signed_download(key, content_type="image/jpeg").url
        self.assertEqual(self.client.get(url).status_code, 200)
        rejected = {
            "another file": url.replace(key, other),
            "a later expiry": url.replace("expires=1", "expires=9"),
            "another content type": url.replace("image%2Fjpeg", "text%2Fhtml"),
            "an added file name": f"{url}&download=x.html",
            "no signature": url.split("&sig=")[0],
            "no query": url.split("?")[0],
        }
        for label, bad_url in rejected.items():
            with self.subTest(label):
                self.assertNotEqual(bad_url, url)
                self.assertEqual(self.client.get(bad_url).status_code, 403)
        with self.subTest("a download link used to upload"):
            put = self.client.put(url, content=JPEG, headers={"Content-Type": "image/jpeg"})
            self.assertEqual(put.status_code, 403)
        with self.subTest("a session-token key does not sign links"):
            forged = storage.LocalStorageProvider(
                root=self.root, signing_key=storage.settings.jwt_secret.encode(), ttl_seconds=300
            )
            self.assertEqual(
                self.client.get(forged.signed_download(key, content_type="image/jpeg").url).status_code, 403
            )

    def test_upload_must_match_the_announced_size_and_type(self) -> None:
        key = new_key()
        signed = self.provider.signed_upload(key, content_type="image/jpeg", size_bytes=len(JPEG))
        for label, body, content_type in (
            ("larger", JPEG + b"!", "image/jpeg"),
            ("smaller", JPEG[:-1], "image/jpeg"),
            ("another type", JPEG, "text/html"),
        ):
            with self.subTest(label):
                response = self.client.put(signed.url, content=body, headers={"Content-Type": content_type})
                self.assertEqual(response.status_code, 403)
        # A chunked upload announces no length, so nothing of it is stored either.
        chunked = self.client.put(signed.url, content=iter([JPEG]), headers=signed.headers)
        self.assertEqual(chunked.status_code, 403)
        self.assertIsNone(self.provider.inspect(key))
        self.assertEqual([p for p in self.root.rglob("*") if p.is_file()], [])

    def test_an_upload_link_never_replaces_a_file(self) -> None:
        key = new_key()
        self.assertEqual(self.upload(key, JPEG).status_code, 200)
        self.assertEqual(self.upload(key, b"\xff\xd8\xff" + b"!" * 61).status_code, 412)
        self.assertEqual(self.provider.path_for(key).read_bytes(), JPEG)

    def test_an_upload_link_dies_with_its_photo(self) -> None:
        key = new_key()
        self.awaiting.return_value = False
        self.assertEqual(self.upload(key, JPEG).status_code, 403)
        # Deleted while the file was still arriving.
        self.awaiting.side_effect = [True, False]
        self.assertEqual(self.upload(key, JPEG).status_code, 403)
        self.assertEqual([p for p in self.root.rglob("*") if p.is_file()], [])

    def test_a_stream_that_lies_about_its_length_is_not_stored(self) -> None:
        import asyncio

        async def chunks(*parts: bytes):
            for part in parts:
                yield part

        key = new_key()
        for parts in ((JPEG, b"more"), (JPEG[:10],)):
            stored = asyncio.run(self.provider.save(key, chunks(*parts), size_bytes=len(JPEG)))
            self.assertFalse(stored)
        self.assertEqual([p for p in self.root.rglob("*") if p.is_file()], [])

    def test_path_traversal_is_rejected(self) -> None:
        outside = self.root.parent / "secret.txt"
        outside.write_text("secret")
        for key in (
            "../secret.txt",
            "brands/../../secret.txt",
            "/etc/passwd",
            "brands//x.jpg",
            "brands/./x.jpg",
            "..\\secret.txt",
            "brands\\..\\..\\secret.txt",
            "C:/Windows/win.ini",
            "brands/x.jpg\x00.png",
            "brands/x.jpg:stream",
            "",
        ):
            with self.subTest(key=key):
                with self.assertRaises(ValueError):
                    self.provider.path_for(key)
                # Even a correctly signed link could not reach it over HTTP.
                claims = {"type": "image/jpeg", "expires": "9999999999"}
                claims["sig"] = self.provider._signature("GET", key, claims)
                url = f"{storage.LOCAL_STORAGE_PATH}/{storage.quote(key, safe='')}"
                self.assertEqual(self.client.get(url, params=claims).status_code, 403)

    def test_delete_removes_files_and_empty_folders(self) -> None:
        key = new_key()
        self.upload(key, JPEG)
        self.provider.delete([key, new_key()])
        self.assertIsNone(self.provider.inspect(key))
        self.assertEqual(list(self.root.iterdir()), [])
        self.provider.delete([key])

    def test_local_routes_are_off_when_files_live_in_r2(self) -> None:
        url = self.provider.signed_download(new_key(), content_type="image/jpeg").url
        self.use_storage(backend="r2")
        self.assertEqual(self.client.get(url).status_code, 404)

    def test_unknown_or_incomplete_backend_is_a_503_not_a_crash(self) -> None:
        for changes, hint in (
            ({"backend": "ftp"}, "STORAGE_BACKEND"),
            ({"backend": "r2", "r2_account_id": "acct", "r2_bucket_name": ""}, "R2_BUCKET_NAME"),
        ):
            with self.subTest(changes):
                self.use_storage(**changes)
                with self.assertRaises(HTTPException) as caught:
                    storage.get_storage()
                self.assertEqual(caught.exception.status_code, 503)
                self.assertIn(hint, caught.exception.detail)


class R2StorageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = storage.R2StorageProvider.from_settings(
            dataclasses.replace(
                storage.settings.storage,
                backend="r2",
                r2_account_id="acct123",
                r2_access_key_id="access",
                r2_secret_access_key="secret-key",
                r2_bucket_name="rallypos-packs",
            )
        )
        self.key = new_key()

    def test_presigned_put_signs_type_and_size(self) -> None:
        signed = self.provider.signed_upload(self.key, content_type="image/jpeg", size_bytes=1234)
        parts, query = urlsplit(signed.url), parse_qs(urlsplit(signed.url).query)
        self.assertEqual(parts.netloc, "acct123.r2.cloudflarestorage.com")
        self.assertEqual(parts.path, f"/rallypos-packs/{self.key}")
        self.assertEqual(query["X-Amz-SignedHeaders"], ["content-length;content-type;host;if-none-match"])
        self.assertEqual(query["X-Amz-Expires"], ["300"])
        self.assertNotIn("checksum", signed.url.lower())
        self.assertNotIn("secret-key", signed.url)
        self.assertEqual(signed.headers, {"Content-Type": "image/jpeg", "If-None-Match": "*"})

    def test_presigned_get_sets_the_download_name(self) -> None:
        saved = self.provider.signed_download(self.key, content_type="image/jpeg", download_name="fox.jpg")
        shown = self.provider.signed_download(self.key, content_type="image/webp")
        self.assertIn('attachment; filename="fox.jpg"', parse_qs(urlsplit(saved.url).query)["response-content-disposition"][0])
        self.assertEqual(parse_qs(urlsplit(shown.url).query)["response-content-disposition"], ["inline"])

    def test_inspect_and_delete_use_the_bucket(self) -> None:
        from botocore.exceptions import ClientError, EndpointConnectionError

        client = mock.Mock()
        provider = storage.R2StorageProvider(client=client, bucket="b", ttl_seconds=300)
        client.get_object.return_value = {
            "Body": mock.Mock(read=lambda: JPEG[:16]),
            "ContentRange": "bytes 0-15/64",
            "ContentLength": 16,
        }
        self.assertEqual(provider.inspect(self.key), storage.StoredObject(64, JPEG[:16]))
        client.get_object.side_effect = ClientError({"ResponseMetadata": {"HTTPStatusCode": 404}}, "GetObject")
        self.assertIsNone(provider.inspect(self.key))
        client.get_object.side_effect = EndpointConnectionError(endpoint_url="https://r2")
        with self.assertRaises(storage.StorageUnavailable):
            provider.inspect(self.key)

        provider.delete(["a/1.jpg", "a/2.jpg"])
        self.assertEqual({c.kwargs["Key"] for c in client.delete_object.call_args_list}, {"a/1.jpg", "a/2.jpg"})
        client.delete_object.side_effect = EndpointConnectionError(endpoint_url="https://r2")
        with self.assertRaises(storage.StorageUnavailable):
            provider.delete(["a/1.jpg"])


class PhotoRequestTests(unittest.TestCase):
    def test_file_signatures(self) -> None:
        self.assertTrue(storage.signature_matches(JPEG, "image/jpeg"))
        self.assertTrue(storage.signature_matches(WEBP, "image/webp"))
        self.assertTrue(storage.signature_matches(b"\x89PNG\r\n\x1a\n....", "image/png"))
        self.assertFalse(storage.signature_matches(b"<html><script>", "image/jpeg"))
        self.assertFalse(storage.signature_matches(JPEG, "image/webp"))

    def test_download_names_are_safe(self) -> None:
        for raw, mime_type, expected in (
            ("DSC_0042.JPG", "image/jpeg", "DSC_0042.JPG"),
            ("..\\..\\evil.exe", "image/jpeg", "evil.exe.jpg"),
            ("/etc/fox.png", "image/png", "fox.png"),
            ('a<b>:"c".webp', "image/webp", "a_b___c_.webp"),
            ("  ", "image/png", "photo.png"),
            ("キツネ.jpeg", "image/jpeg", "キツネ.jpeg"),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(clean_photo_filename(raw, mime_type), expected)
        self.assertEqual(len(clean_photo_filename("x" * 399, "image/jpeg")), 200)

    def test_only_photo_types_are_accepted(self) -> None:
        base = {"filename": "a.jpg", "master_size_bytes": 1, "preview_size_bytes": 1, "width": 1, "height": 1}
        for mime_type in ("image/jpeg", "image/png", "image/webp"):
            CreateAlbumPhotoRequest(mime_type=mime_type, **base)
        for mime_type in ("image/gif", "image/svg+xml", "application/zip", "text/html"):
            with self.subTest(mime_type), self.assertRaises(ValidationError):
                CreateAlbumPhotoRequest(mime_type=mime_type, **base)
        with self.assertRaises(ValidationError):
            CreateAlbumPhotoRequest(mime_type="image/jpeg", **{**base, "preview_size_bytes": 2_000_001})


if __name__ == "__main__":
    unittest.main()
