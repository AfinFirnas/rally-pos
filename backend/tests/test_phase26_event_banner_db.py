"""Phase 26 over HTTP on a real database: uploading, showing, replacing and
removing an event's banner, who may do it, the Storage tab, and migration 022."""

from __future__ import annotations

import dataclasses
import io
import tempfile
import uuid
from pathlib import Path
from typing import Any
from unittest import mock

import httpx
from PIL import Image, ImageCms

from app import config
from app.digital import storage
from app.events import banner_image
from app.events.routes import banner as banner_routes
from live_db import ACTIVE_EVENT, ARCHIVED_EVENT, KITSUNE, KITSUNE_BOOTH, ORGANIZER, SQL_DIR, TEST_DB_URL
from test_phase25_cashier_mode_db import CashierCase

MIGRATION_022 = SQL_DIR / "migrations" / "022_phase26_event_banner.sql"
BANNER = f"/api/events/{ACTIVE_EVENT}/banner"
STORAGE = "/api/organizer/storage"
FORMATS = {"JPEG": ("poster.jpg", "image/jpeg"), "PNG": ("poster.png", "image/png"), "WEBP": ("poster.webp", "image/webp")}
RED, BLUE = (220, 30, 30), (20, 40, 220)


def picture(size: tuple[int, int] = (320, 180), color: Any = RED, kind: str = "PNG", mode: str = "RGB", **save: Any) -> bytes:
    file = io.BytesIO()
    Image.new(mode, size, color).save(file, kind, **save)
    return file.getvalue()


def opened(data: bytes) -> Image.Image:
    image = Image.open(io.BytesIO(data))
    image.load()
    return image


def close_to(pixel: Any, color: tuple[int, int, int]) -> bool:
    return all(abs(a - b) < 14 for a, b in zip(pixel[:3], color))


class BannerCase(CashierCase):
    def setUp(self) -> None:
        super().setUp()
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.use_storage(backend="local", local_dir=self.root)

    # ------------------------------------------------------------------ helpers
    def use_storage(self, **changes: Any) -> None:
        settings = storage.settings
        patcher = mock.patch.object(
            storage, "settings", dataclasses.replace(settings, storage=dataclasses.replace(settings.storage, **changes))
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def post(self, data: bytes, user: str | None = ORGANIZER, *, path: str = BANNER, kind: str = "PNG") -> httpx.Response:
        name, mime = FORMATS[kind]
        return self.send("POST", path, user, files={"file": (name, data, mime)})

    def upload(self, data: bytes | None = None, **kwargs: Any) -> str:
        response = self.post(data or picture(), **kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["event"]["banner_url"]

    def show(self, url: str, status: int = 200) -> httpx.Response:
        """What a browser without a session gets."""
        response = self.client.get(url)
        self.assertEqual(response.status_code, status, response.text if status != 200 else "")
        return response

    def files(self) -> list[Path]:
        return [p for p in self.root.rglob("*") if p.is_file()]

    def banner_urls(self, event: str = ACTIVE_EVENT) -> set[str | None]:
        """The banner in every answer that lists or shows the event."""
        found = [
            next(e for e in self.call("GET", path, user)["events"] if e["id"] == event)
            for path, user in (
                ("/api/events/public", None), ("/api/events", None), ("/api/events", KITSUNE), ("/api/events", ORGANIZER),
                (f"/api/events?event_id={event}", KITSUNE),
            )
        ]
        found += [self.call("GET", f"/api/events/{event}", user)["event"] for user in (None, KITSUNE, ORGANIZER)]
        locked = self.lock()
        found.append(next(e for e in self.ask(locked, "GET", "/api/events")["events"] if e["id"] == event))
        found.append(self.ask(locked, "GET", f"/api/events/{event}")["event"])
        for row in found:
            self.assertIn("banner_url", row)
            self.assertNotIn("banner_storage_key", row)
        return {row["banner_url"] for row in found}


class BannerTests(BannerCase):
    def test_upload_show_replace_remove(self) -> None:
        self.assertEqual(self.banner_urls(), {None})
        seen: list[str] = []
        for kind in FORMATS:
            with self.subTest(kind):
                url = self.upload(picture(kind=kind), kind=kind)
                self.assertNotIn(url, seen)
                self.assertEqual(self.banner_urls(), {url})

                shown = self.show(url)
                self.assertEqual(shown.headers["content-type"], "image/webp")
                self.assertEqual(shown.headers["cache-control"], "public, max-age=31536000, immutable")
                self.assertEqual(shown.headers["x-content-type-options"], "nosniff")
                self.assertEqual((opened(shown.content).format, opened(shown.content).size), ("WEBP", (320, 180)))

                # Only the newest file is left, and the old address is dead.
                self.assertEqual([p.read_bytes() for p in self.files()], [shown.content])
                for old in seen:
                    self.show(old, 404)
                seen.append(url)

        removed = self.call("DELETE", BANNER, ORGANIZER)["event"]
        self.assertIsNone(removed["banner_url"])
        self.assertEqual(self.banner_urls(), {None})
        self.show(seen[-1], 404)
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertIsNone(self.call("DELETE", BANNER, ORGANIZER)["event"]["banner_url"])  # twice is fine
        self.assertEqual(self.sql("SELECT * FROM public.deleted_photo_files"), [])

    def test_a_banner_belongs_to_its_event_and_changes_nothing_else(self) -> None:
        def others() -> list[dict[str, Any]]:
            return self.sql(
                "SELECT to_jsonb(e) - ARRAY['banner_storage_key', 'banner_size_bytes', 'banner_updated_at', 'updated_at'] AS e "
                "FROM public.events e ORDER BY id"
            )

        before = others()
        url = self.upload()
        archived = self.upload(picture(color=BLUE), path=f"/api/events/{ARCHIVED_EVENT}/banner")
        self.assertEqual(others(), before)
        self.assertTrue(close_to(opened(self.show(url).content).getpixel((5, 5)), RED))
        self.assertTrue(close_to(opened(self.show(archived).content).getpixel((5, 5)), BLUE))
        self.show(url.replace(ACTIVE_EVENT, ARCHIVED_EVENT), 404)

        # Edit Event and Start / End keep the banner.
        path = f"/api/organizer/events/{ACTIVE_EVENT}"
        self.assertEqual(self.call("PATCH", path, ORGANIZER, json={"name": "Renamed"})["event"]["banner_url"], url)
        ended = self.call("PATCH", f"{path}/status", ORGANIZER, json={"status": "archived"})["event"]
        self.assertEqual(ended["banner_url"], url)

    def test_only_organizers(self) -> None:
        url = self.upload()
        visitor, locked = self.newcomer().id, self.lock()
        for user, status in ((None, 401), (visitor, 403), (KITSUNE, 403)):
            with self.subTest(user=user):
                self.assertEqual(self.post(picture(color=BLUE), user).status_code, status)
                self.call("DELETE", BANNER, user, status)
        name, mime = FORMATS["PNG"]
        self.refused(locked, "POST", BANNER, files={"file": (name, picture(), mime)})
        self.refused(locked, "DELETE", BANNER)
        # An organizer who locked this phone to their booth is a helper there, too.
        self.sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'organizer') ON CONFLICT DO NOTHING",
            (KITSUNE,),
        )
        self.refused(self.lock(), "DELETE", BANNER)
        self.assertEqual(self.banner_urls(), {url})
        self.show(url)

    def test_strangers_are_refused_before_the_upload_is_read(self) -> None:
        with mock.patch.object(banner_routes.Request, "form", side_effect=AssertionError("read the upload")):
            self.assertEqual(self.post(picture(), None).status_code, 401)
            self.assertEqual(self.post(picture(), KITSUNE).status_code, 403)

    def test_what_is_not_a_picture_is_a_400(self) -> None:
        url = self.upload()
        noise = Image.effect_noise((300, 300), 80).convert("RGB")
        whole = io.BytesIO()
        noise.save(whole, "JPEG")
        gif = io.BytesIO()
        noise.save(gif, "GIF")
        for label, data in {
            "svg": b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
            "html": b"<!doctype html><script>alert(1)</script>",
            "empty": b"",
            "only the first bytes of a PNG": b"\x89PNG\r\n\x1a\n" + b"x" * 200,
            "cut off": whole.getvalue()[: len(whole.getvalue()) // 2],
            "gif": gif.getvalue(),
        }.items():
            with self.subTest(label):
                response = self.post(data)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(response.json()["error"], banner_image.NOT_AN_IMAGE_MESSAGE)
        for label, request in {
            "no form": {},
            "json": {"json": {"file": "x"}},
            "another field": {"files": {"banner": ("a.png", picture(), "image/png")}},
            "text instead of a file": {"data": {"file": "x"}},
            "two files": {"files": [("file", ("a.png", picture(), "image/png"))] * 2},
            "broken form": {"content": b"--x\r\nnonsense", "headers": {"Content-Type": "multipart/form-data; boundary=x"}},
            "no boundary": {"content": b"abc", "headers": {"Content-Type": "multipart/form-data"}},
        }.items():
            with self.subTest(label):
                self.assertEqual(
                    self.call("POST", BANNER, ORGANIZER, 400, **request)["error"], banner_routes.NO_FILE_MESSAGE
                )
        self.assertEqual(self.banner_urls(), {url})
        self.assertEqual(len(self.files()), 1)

    def test_too_large_is_a_413(self) -> None:
        limit = banner_routes.MAX_BANNER_BYTES
        self.assertEqual(limit, 8 * 1024 * 1024)
        # A real picture of exactly 8 MB: over the limit of every other route.
        self.upload(picture().ljust(limit, b"\0"))
        for label, extra in {"one byte": 1, "far too large": 3_000_000}.items():
            with self.subTest(label):
                response = self.post(picture().ljust(limit + extra, b"\0"))
                self.assertEqual(response.status_code, 413, response.text)
                self.assertEqual(response.json()["error"], "Banner images can be up to 8 MB.")
        # Without a Content-Length, and other routes keep the small limit.
        chunk = b"x" * 1_000_000
        form = {"Content-Type": "multipart/form-data; boundary=x"}
        start = b'--x\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\n\r\n'
        response = self.send("POST", BANNER, ORGANIZER, content=iter([start, *[chunk] * 9]), headers=form)
        self.assertEqual(response.status_code, 413, response.text)
        for method, path in (("POST", "/api/organizer/events"), ("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}"),
                             ("DELETE", BANNER), ("POST", f"{BANNER}/x")):
            with self.subTest(path):
                self.assertEqual(self.send(method, path, ORGANIZER, content=chunk * 3).status_code, 413)

    def test_a_picture_with_too_many_pixels_is_not_unpacked(self) -> None:
        bomb = io.BytesIO()
        Image.new("1", (20_000, 20_000)).save(bomb, "PNG")
        with mock.patch.object(banner_image, "_convert", side_effect=AssertionError("unpacked")):
            for data in (bomb.getvalue(), picture((8_000, 7_000), kind="JPEG")):
                response = self.post(data)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(response.json()["error"], banner_image.TOO_MANY_PIXELS_MESSAGE)

    def test_unknown_events_and_files(self) -> None:
        url = self.upload()
        nowhere = f"/api/events/{uuid.uuid4()}/banner"
        self.assertEqual(self.post(picture(), path=nowhere).status_code, 404)
        self.call("DELETE", nowhere, ORGANIZER, 404)
        self.assertEqual(self.post(picture(), path="/api/events/nope/banner").status_code, 422)
        file_name = url.rpartition("/")[2]
        for name in (f"{uuid.uuid4()}.webp", "x.webp", file_name.upper(), file_name.removesuffix(".webp"),
                     f"{file_name}.part", "%2e%2e%2f%2e%2e%2f.env", "..%5C..%5C.env"):
            with self.subTest(name):
                self.show(f"{BANNER}/{name}", 404)
        self.assertEqual(self.client.get(f"{BANNER}/x.webp").headers["cache-control"], "no-store")
        self.assertEqual(len(self.files()), 1)

    def test_a_banner_needs_no_database_connection(self) -> None:
        url = self.upload()
        with mock.patch.object(type(self), "request_conn", side_effect=AssertionError("asked the database")):
            self.show(url)


class PictureTests(BannerCase):
    def converted(self, data: bytes, kind: str = "PNG") -> Image.Image:
        return opened(self.show(self.upload(data, kind=kind)).content)

    def test_large_pictures_are_made_smaller_and_small_ones_kept(self) -> None:
        for size, expected in {
            (3200, 1800): (1600, 900), (4000, 3000): (1600, 1200), (1500, 3000): (600, 1200),
            (1600, 1200): (1600, 1200), (800, 450): (800, 450),
        }.items():
            with self.subTest(size):
                self.assertEqual(self.converted(picture(size, kind="JPEG"), "JPEG").size, expected)

    def test_phone_photos_are_upright_and_tell_nothing(self) -> None:
        # Stored lying on its side: red on the left means red at the top once turned.
        photo = Image.new("RGB", (400, 200), BLUE)
        photo.paste(RED, (0, 0, 200, 200))
        exif = Image.Exif()
        exif[0x0112] = 6
        exif[0x010F] = "SecretPhone"
        exif.get_ifd(0x8825)[1] = "S"
        file = io.BytesIO()
        photo.save(file, "JPEG", quality=95, exif=exif, comment=b"SecretComment")
        self.assertIn(b"SecretPhone", file.getvalue())

        url = self.upload(file.getvalue(), kind="JPEG")
        stored = self.show(url).content
        banner = opened(stored)
        self.assertEqual(banner.size, (200, 400))
        self.assertTrue(close_to(banner.getpixel((100, 40)), RED))
        self.assertTrue(close_to(banner.getpixel((100, 360)), BLUE))
        self.assertEqual(dict(banner.getexif()), {})
        for trace in (b"Secret", b"EXIF", b"XMP ", b"ICCP"):
            self.assertNotIn(trace, stored)

    def test_every_kind_of_picture_works(self) -> None:
        self.assertEqual(self.converted(picture(mode="RGBA", color=(*RED, 128))).mode, "RGBA")
        see_through = Image.new("P", (40, 40), 0)
        see_through.putpalette([*RED, *BLUE])
        file = io.BytesIO()
        see_through.save(file, "PNG", transparency=0)
        self.assertEqual(self.converted(file.getvalue()).getpixel((3, 3))[3], 0)
        for kind, mode, color in (("PNG", "L", 200), ("PNG", "1", 1), ("PNG", "LA", (90, 255)), ("JPEG", "CMYK", (0, 200, 200, 0)),
                                  ("JPEG", "L", 90), ("PNG", "I;16", 40_000)):
            with self.subTest(kind=kind, mode=mode):
                self.assertEqual(self.converted(picture(kind=kind, mode=mode, color=color), kind).size, (320, 180))
        moving = io.BytesIO()
        Image.new("RGB", (60, 60), RED).save(
            moving, "WEBP", save_all=True, append_images=[Image.new("RGB", (60, 60), BLUE)], duration=100
        )
        self.assertEqual(getattr(self.converted(moving.getvalue(), "WEBP"), "n_frames", 1), 1)

    def test_color_profiles_are_applied_not_dropped(self) -> None:
        srgb = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
        self.assertTrue(close_to(self.converted(picture(icc_profile=srgb)).getpixel((5, 5)), RED))
        self.assertTrue(close_to(self.converted(picture(icc_profile=b"not a profile")).getpixel((5, 5)), RED))
        with mock.patch.object(banner_image.ImageCms, "profileToProfile", wraps=ImageCms.profileToProfile) as applied:
            self.converted(picture(icc_profile=srgb))
        applied.assert_called_once()


class BannerStorageTests(BannerCase):
    def overview(self) -> dict[str, Any]:
        return self.call("GET", STORAGE, ORGANIZER)

    def test_the_storage_tab_counts_banners_but_charges_no_booth(self) -> None:
        before = self.overview()
        self.assertEqual((before["event_banner_count"], before["event_banner_bytes"]), (0, 0))
        self.upload(picture(color=BLUE))
        self.upload()
        (file,) = self.files()
        after = self.overview()
        self.assertEqual((after["event_banner_count"], after["event_banner_bytes"]), (1, file.stat().st_size))
        self.assertEqual(after["used_bytes"], before["used_bytes"] + file.stat().st_size)
        self.assertEqual(after["brands"], before["brands"])
        self.call("DELETE", BANNER, ORGANIZER)
        self.assertEqual(self.overview(), before)

    def test_photo_cleanup_leaves_banners_alone(self) -> None:
        url = self.upload()
        album = self.call("POST", f"/api/booths/{KITSUNE_BOOTH}/albums", KITSUNE, 201, json={"title": "Pack"})["album"]["id"]
        self.sql(
            """INSERT INTO public.digital_album_photos (id, album_id, filename, mime_type, master_object_key,
                   preview_object_key, master_size_bytes, preview_size_bytes, width, height, sort_order, created_at)
               VALUES (gen_random_uuid(), %s, 'a.jpg', 'image/jpeg', 'brands/x/a.jpg', 'brands/x/b.webp', 9, 9, 1, 1, 1,
                       NOW() - INTERVAL '3 hours')""",
            (album,),
        )
        self.sql("INSERT INTO public.deleted_photo_files VALUES ('brands/x/c.jpg', NULL, 9, NOW() - INTERVAL '1 hour')")
        self.call("POST", f"/api/booths/{KITSUNE_BOOTH}/albums/{album}/photos", KITSUNE, 201, json={
            "filename": "b.jpg", "mime_type": "image/jpeg", "master_size_bytes": 64, "preview_size_bytes": 32,
            "width": 4, "height": 3,
        })
        self.assertEqual(self.sql("SELECT * FROM public.deleted_photo_files"), [])  # the cleanup did run
        self.show(url)

    def test_a_full_storage_refuses_new_banners(self) -> None:
        url = self.upload()
        (file,) = self.files()
        used = self.overview()["used_bytes"]
        self.use_storage(max_storage_bytes=used)
        self.upload()  # the same picture instead of the old one still fits
        response = self.post(picture((1200, 900), color=BLUE), path=f"/api/events/{ARCHIVED_EVENT}/banner")
        self.assertEqual(response.status_code, 507, response.text)
        self.assertEqual(len(self.files()), 1)
        self.show(url, 404)

    def test_an_old_file_that_could_not_be_deleted_goes_with_the_next_upload(self) -> None:
        first = self.upload()
        with mock.patch.object(storage.LocalStorageProvider, "delete", side_effect=storage.StorageUnavailable()):
            second = self.upload(picture(color=BLUE))
        self.assertEqual(self.banner_urls(), {second})
        self.assertEqual(len(self.files()), 2)
        self.assertGreater(self.overview()["used_bytes"], self.overview()["event_banner_bytes"])  # still counted
        self.upload()
        self.assertEqual(len(self.files()), 1)
        self.show(first, 404)
        self.assertEqual(self.sql("SELECT * FROM public.deleted_photo_files"), [])

    def test_a_failure_keeps_the_old_banner_and_leaves_no_file(self) -> None:
        url = self.upload()
        with mock.patch.object(storage.LocalStorageProvider, "write", side_effect=storage.StorageUnavailable()):
            self.assertEqual(self.post(picture(color=BLUE)).status_code, 503)
        with mock.patch("app.events.banner._set_banner", side_effect=RuntimeError("database gone")):
            self.assertEqual(self.post(picture(color=BLUE)).status_code, 500)
        self.assertEqual(self.banner_urls(), {url})
        self.assertEqual(len(self.files()), 1)
        self.show(url)

    def test_sales_go_on_while_the_storage_is_slow(self) -> None:
        """The event's row is not locked during the upload to R2."""
        buyer = self.newcomer()
        write = storage.LocalStorageProvider.write

        def slow_write(*args: Any, **kwargs: Any) -> None:
            self.sale(buyer.qr, 25_000)
            write(*args, **kwargs)

        with mock.patch.object(storage.LocalStorageProvider, "write", slow_write):
            self.upload()

    def test_r2_gets_the_same_file(self) -> None:
        from botocore.exceptions import ClientError, EndpointConnectionError

        bucket: dict[str, bytes] = {}
        client = mock.Mock()

        def get_object(*, Bucket: str, Key: str) -> dict[str, Any]:
            if Key not in bucket:
                raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 404}}, "GetObject")
            return {"Body": io.BytesIO(bucket[Key])}

        client.get_object.side_effect = get_object
        client.put_object.side_effect = lambda *, Bucket, Key, Body, ContentType: bucket.update({Key: Body})
        client.delete_object.side_effect = lambda *, Bucket, Key: bucket.pop(Key, None)
        self.use_storage(backend="r2")
        provider = storage.R2StorageProvider(client=client, bucket="b", ttl_seconds=300)
        patcher = mock.patch.object(storage, "_r2_storage", return_value=provider)
        patcher.start()
        self.addCleanup(patcher.stop)

        first, second = self.upload(), self.upload(picture(color=BLUE))
        self.assertEqual(client.put_object.call_args.kwargs["ContentType"], "image/webp")
        self.assertEqual(list(bucket), [f"events/{ACTIVE_EVENT}/banner/{second.rpartition('/')[2]}"])
        self.assertEqual(self.show(second).headers["content-type"], "image/webp")
        self.show(first, 404)
        client.get_object.side_effect = EndpointConnectionError(endpoint_url="https://r2")
        down = self.client.get(second)
        self.assertEqual((down.status_code, down.headers["cache-control"]), (503, "no-store"))
        self.call("DELETE", BANNER, ORGANIZER)
        self.assertEqual((bucket, self.files()), ({}, []))


class Migration022Tests(BannerCase):
    COLUMNS = ("banner_storage_key", "banner_size_bytes", "banner_updated_at")

    def migrate(self) -> list[str]:
        notices: list[str] = []
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.add_notice_handler(lambda n: notices.append(n.message_primary))
            conn.execute(MIGRATION_022.read_text(encoding="utf-8"))
        return notices

    def undo(self) -> None:
        self.sql(f"ALTER TABLE public.events {', '.join(f'DROP COLUMN {c} CASCADE' for c in self.COLUMNS)}")

    def test_it_builds_the_same_schema_and_runs_twice(self) -> None:
        whole = self.shape()
        url = self.upload()
        self.assertIn("Migration 022 verified", self.migrate()[-1])  # on a new database it changes nothing
        self.assertEqual(self.shape(), whole)
        self.assertEqual(self.banner_urls(), {url})

        self.undo()
        self.assertNotEqual(self.shape(), whole)
        events = self.sql("SELECT * FROM public.events ORDER BY id")
        for _ in range(2):
            self.assertIn("Migration 022 verified", self.migrate()[-1])
            self.assertEqual(self.shape(), whole)
        nothing = dict.fromkeys(self.COLUMNS)
        self.assertEqual(self.sql("SELECT * FROM public.events ORDER BY id"), [{**e, **nothing} for e in events])
        self.assertEqual(self.banner_urls(), {None})
        self.upload()

    def test_the_api_runs_before_the_migration(self) -> None:
        self.undo()
        self.assertEqual(self.banner_urls(), {None})
        self.assertEqual(self.overview_banners(), (0, 0))
        self.sale(self.newcomer().qr, 25_000)
        self.call("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}", ORGANIZER, json={"name": "Still works"})
        for response in (self.post(picture()), self.send("DELETE", BANNER, ORGANIZER)):
            self.assertEqual(response.status_code, 503)
            self.assertIn("022", response.json()["message"])
        self.assertEqual(self.files(), [])

    def overview_banners(self) -> tuple[int, int]:
        overview = self.call("GET", STORAGE, ORGANIZER)
        return overview["event_banner_count"], overview["event_banner_bytes"]

    def test_half_a_banner_cannot_be_stored(self) -> None:
        for change in ("banner_storage_key = 'x'", "banner_storage_key = 'x', banner_size_bytes = 0, banner_updated_at = NOW()"):
            with self.subTest(change), self.assertRaises(self.psycopg.errors.CheckViolation):
                self.sql(f"UPDATE public.events SET {change}")

    def test_it_needs_021(self) -> None:
        self.sql("DROP TABLE public.cashier_mode_locks")
        with self.assertRaises(self.psycopg.errors.RaiseException):
            self.migrate()


class ConfigTests(BannerCase):
    def test_banners_use_the_photo_storage(self) -> None:
        self.assertEqual(config.settings.storage.max_storage_bytes, storage.storage_settings().max_storage_bytes)
        self.upload()
        (file,) = self.files()
        self.assertEqual(file.relative_to(self.root).parts[:3], ("events", ACTIVE_EVENT, "banner"))
