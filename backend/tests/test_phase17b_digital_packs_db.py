"""Phase 17b: photo packs end to end over HTTP, against a disposable PostgreSQL database.

Quotas, the upload flow, unlock on sale and claim, revocation on void, and who
can see what. Runs only when RALLYPOS_TEST_DATABASE_URL names a *test* database
(its public schema is dropped and recreated for every test).
"""

from __future__ import annotations

import dataclasses
import json
import os
import tempfile
import unittest
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

from fastapi.testclient import TestClient

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "")
SQL_DIR = Path(__file__).resolve().parents[1] / "sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER = "20000000-0000-4000-8000-000000000001"
KITSUNE = "20000000-0000-4000-8000-000000000101"
PIXEL_NEKO = "20000000-0000-4000-8000-000000000102"
RIZKY = "20000000-0000-4000-8000-000000000201"
KITSUNE_BRAND = "31000000-0000-4000-8000-000000000001"
KITSUNE_BOOTH = "30000000-0000-4000-8000-000000000101"
PIXEL_BOOTH = "30000000-0000-4000-8000-000000000102"
SHIKISHI = "50000000-0000-4000-8000-000000000001"
VOID_PIN = "123456"

MB = 1_000_000
JPEG_HEAD = b"\xff\xd8\xff\xe0"
WEBP_HEAD = b"RIFF\x00\x00\x00\x00WEBP"


def jpeg(size: int = 64) -> bytes:
    return JPEG_HEAD + b"j" * (size - len(JPEG_HEAD))


def webp(size: int = 32) -> bytes:
    return WEBP_HEAD + b"w" * (size - len(WEBP_HEAD))


@unittest.skipUnless(
    TEST_DB_URL and "test" in TEST_DB_URL.rsplit("/", 1)[-1].split("?", 1)[0].lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase17bDbTests(unittest.TestCase):
    def setUp(self) -> None:
        import psycopg
        from psycopg.rows import dict_row

        from app import live_events
        from app.database import get_db
        from app.digital import storage, uploads
        from app.identity.dependencies import (
            get_current_user,
            get_optional_current_user,
            get_optional_user_or_cashier,
            get_user_or_cashier,
        )
        from app.main import app
        from app.sales import checkout

        self.psycopg, self.dict_row, self.storage = psycopg, dict_row, storage
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.start(
            mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0))
        )
        self.start(mock.patch.object(live_events.hub, "publish", side_effect=lambda *a, **k: None))
        self.start(mock.patch.object(uploads, "pool", SimpleNamespace(connection=self.request_conn)))
        self.limits(backend="local", local_dir=self.root)

        self.user_id: str | None = KITSUNE

        def request_db() -> Iterator[Any]:
            with self.request_conn() as conn:
                yield conn

        app.dependency_overrides = {
            get_db: request_db,
            get_current_user: lambda: self.load_user(self.user_id),
            get_optional_current_user: lambda: self.load_user(self.user_id) if self.user_id else None,
            get_user_or_cashier: lambda: self.load_user(self.user_id),
            get_optional_user_or_cashier: lambda: self.load_user(self.user_id) if self.user_id else None,
        }
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app)

    # ------------------------------------------------------------------ helpers
    def start(self, patcher: Any) -> None:
        patcher.start()
        self.addCleanup(patcher.stop)

    def limits(self, **changes: Any) -> None:
        settings = self.storage.settings
        self.start(
            mock.patch.object(
                self.storage,
                "settings",
                dataclasses.replace(settings, storage=dataclasses.replace(settings.storage, **changes)),
            )
        )

    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row, autocommit=False)
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def sql(self, statement: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        with self.request_conn() as conn:
            cur = conn.execute(statement, params or None)
            return cur.fetchall() if cur.description else []

    def load_user(self, user_id: str | None) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def call(self, method: str, path: str, *, user: str | None = KITSUNE, status: int = 200, **kwargs: Any) -> Any:
        self.user_id = user
        response = self.client.request(method, path, **kwargs)
        self.assertEqual(response.status_code, status, response.text)
        return response.json() if response.content else None

    def albums_path(self, *parts: Any, booth: str = KITSUNE_BOOTH) -> str:
        return "/".join([f"/api/booths/{booth}/albums", *map(str, parts)])

    def new_album(self, title: str = "Fox Shrine Set") -> str:
        return self.call("POST", self.albums_path(), json={"title": title}, status=201)["album"]["id"]

    def photo_request(self, name: str = "fox.jpg", master: int = 64, preview: int = 32) -> dict[str, Any]:
        return {
            "filename": name,
            "mime_type": "image/jpeg",
            "master_size_bytes": master,
            "preview_size_bytes": preview,
            "width": 4000,
            "height": 6000,
        }

    def reserve(self, album: str, *, status: int = 201, **request: Any) -> Any:
        return self.call(
            "POST", self.albums_path(album, "photos"), json=self.photo_request(**request), status=status
        )

    def put(self, upload: dict[str, Any], body: bytes) -> int:
        return self.client.put(upload["url"], content=body, headers=upload["headers"]).status_code

    def add_photo(self, album: str, name: str = "fox.jpg") -> str:
        intent = self.reserve(album, name=name)
        self.assertEqual(self.put(intent["master_upload"], jpeg()), 200)
        self.assertEqual(self.put(intent["preview_upload"], webp()), 200)
        self.call("POST", self.albums_path(album, "photos", intent["photo_id"], "complete"))
        return intent["photo_id"]

    def sell_album_as(self, album: str, item_type: str = "digital", price: int = 90_000) -> str:
        item = self.call(
            "POST",
            f"/api/tenants/{KITSUNE_BRAND}/items",
            json={
                "item_name": f"HD Pack ({item_type})",
                "price_idr": price,
                "item_type": item_type,
                "digital_album_id": album,
            },
            status=201,
        )["item"]
        self.assertEqual((item["item_type"], item["digital_album_id"]), (item_type, album))
        return item["id"]

    def visitor(self, name: str = "PackFan") -> dict[str, str]:
        ids = {"user": str(uuid.uuid4()), "qr": f"EV-{uuid.uuid4().hex[:6].upper()}"}
        self.sql(
            "INSERT INTO public.users (id, email, username, password_hash, email_verified_at) VALUES (%s, %s, %s, 'DEMO_HASH_test', NOW())",
            (ids["user"], f"{name.lower()}@test.local", name),
        )
        self.sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')", (ids["user"],)
        )
        self.sql(
            "INSERT INTO public.event_participants (event_id, user_id, qr_code) VALUES (%s, %s, %s)",
            (ACTIVE_EVENT, ids["user"], ids["qr"]),
        )
        return ids

    def checkout(self, item: str, visitor: dict[str, str] | None, *, tx: str | None = None) -> Any:
        return self.call(
            "POST",
            "/api/pos/checkout",
            json={
                "client_tx_id": tx or f"tx-{uuid.uuid4()}",
                "event_id": ACTIVE_EVENT,
                "tenant_event_id": KITSUNE_BOOTH,
                "buyer_qr_code": visitor["qr"] if visitor else None,
                "actual_amount_idr": 1,
                "items": [{"tenant_item_id": item, "item_name": "x", "unit_price_idr": 1, "quantity": 1}],
            },
        )

    def void(self, transaction_id: str) -> None:
        self.call("POST", "/api/pos/reverse", json={"transaction_id": transaction_id, "admin_void_pin": VOID_PIN})

    def packs(self, user: str) -> list[dict[str, Any]]:
        return self.call("GET", "/api/collection/albums", user=user)["packs"]

    def stored_files(self) -> int:
        return sum(1 for path in self.root.rglob("*") if path.is_file())

    # ------------------------------------------------------------------ uploads
    def test_upload_flow_publishes_a_photo_and_counts_its_size(self) -> None:
        album = self.new_album()
        intent = self.reserve(album)
        # Reserved: counted against the quota, but not part of the album yet.
        detail = self.call("GET", self.albums_path(album))
        self.assertEqual((detail["album"]["photo_count"], detail["photos"]), (0, []))
        self.assertEqual(detail["usage"]["used_bytes"], 96)

        complete = self.albums_path(album, "photos", intent["photo_id"], "complete")
        self.call("POST", complete, status=422)  # nothing uploaded yet
        self.assertEqual(self.put(intent["master_upload"], jpeg()), 200)
        self.assertEqual(self.put(intent["preview_upload"], webp()), 200)
        detail = self.call("POST", complete)
        self.assertEqual(self.call("POST", complete)["album"]["photo_count"], 1)  # confirming twice is fine

        photo = detail["photos"][0]
        self.assertEqual((photo["filename"], photo["size_bytes"]), ("fox.jpg", 64))
        self.assertEqual(self.client.get(photo["preview_url"]).content, webp())
        self.assertNotIn("object_key", json.dumps(detail))
        self.assertEqual(detail["usage"], {
            "used_bytes": 96, "quota_bytes": 1000 * MB, "max_photo_bytes": 50 * MB, "max_photos_per_album": 60,
        })

    def test_a_file_that_is_not_an_image_is_never_published(self) -> None:
        album = self.new_album()
        intent = self.reserve(album)
        self.assertEqual(self.put(intent["master_upload"], b"<html>".ljust(64)), 200)
        self.assertEqual(self.put(intent["preview_upload"], webp()), 200)
        error = self.call("POST", self.albums_path(album, "photos", intent["photo_id"], "complete"), status=422)
        self.assertIn("JPG, PNG and WebP", error["error"])
        # The browser then cancels the upload: space and files are gone.
        self.call("DELETE", self.albums_path(album, "photos", intent["photo_id"]))
        self.assertEqual(self.stored_files(), 0)
        self.assertEqual(self.call("GET", self.albums_path())["usage"]["used_bytes"], 0)

    def test_reorder_cover_and_delete(self) -> None:
        album = self.new_album()
        first, second, third = (self.add_photo(album, f"{n}.jpg") for n in "abc")
        ordered = self.call("PUT", self.albums_path(album, "photos/order"), json={"photo_ids": [third, first, second]})
        self.assertEqual([p["id"] for p in ordered["photos"]], [third, first, second])
        self.assertEqual(ordered["album"]["cover_photo_id"], third)  # the first photo until one is chosen
        self.call("PUT", self.albums_path(album, "photos/order"), json={"photo_ids": [third, first]}, status=409)
        self.call("PUT", self.albums_path(album, "photos/order"), json={"photo_ids": [first, first, third]}, status=409)

        covered = self.call("PATCH", self.albums_path(album), json={"cover_photo_id": second})
        self.assertEqual(covered["album"]["cover_photo_id"], second)
        self.assertEqual(covered["album"]["title"], "Fox Shrine Set")

        self.assertEqual(self.stored_files(), 6)
        self.call("DELETE", self.albums_path(album, "photos", second))
        self.assertEqual(self.stored_files(), 4)
        detail = self.call("GET", self.albums_path(album))
        self.assertEqual(detail["usage"]["used_bytes"], 2 * 96)
        self.assertEqual(detail["album"]["cover_photo_id"], third)

    def test_a_storage_failure_keeps_the_photo_and_its_quota(self) -> None:
        album = self.new_album()
        photo = self.add_photo(album)
        with mock.patch.object(
            self.storage.LocalStorageProvider, "delete", side_effect=self.storage.StorageUnavailable()
        ):
            self.call("DELETE", self.albums_path(album, "photos", photo), status=503)
        self.assertEqual(self.call("GET", self.albums_path(album))["album"]["photo_count"], 1)

    def test_abandoned_uploads_give_their_space_back(self) -> None:
        album = self.new_album()
        stale = self.reserve(album)
        self.put(stale["master_upload"], jpeg())
        fresh = self.reserve(album)
        self.sql(
            "UPDATE public.digital_album_photos SET created_at = NOW() - INTERVAL '3 hours' WHERE id = %s",
            (stale["photo_id"],),
        )
        self.reserve(album)
        left = {str(r["id"]) for r in self.sql("SELECT id FROM public.digital_album_photos")}
        self.assertNotIn(stale["photo_id"], left)
        self.assertIn(fresh["photo_id"], left)
        self.assertEqual(len(left), 2)
        self.assertEqual(self.stored_files(), 0)

    # ------------------------------------------------------------------- quotas
    def test_photo_size_cap(self) -> None:
        album = self.new_album()
        error = self.reserve(album, master=50 * MB + 1, status=413)
        self.assertEqual(error["error"], "Photos can be up to 50 MB each.")
        self.reserve(album, master=50 * MB)

    def test_album_photo_cap(self) -> None:
        album = self.new_album()
        self.sql(
            """
            INSERT INTO public.digital_album_photos
                (album_id, filename, mime_type, master_object_key, preview_object_key,
                 master_size_bytes, preview_size_bytes, width, height, uploaded_at)
            SELECT %s, 'p.jpg', 'image/jpeg', 'm' || n, 'p' || n, 1, 1, 1, 1, NOW() FROM generate_series(1, 59) n
            """,
            (album,),
        )
        self.reserve(album)  # number 60
        self.assertIn("up to 60 photos", self.reserve(album, status=409)["error"])
        self.reserve(self.new_album("Second"))

    def test_booth_quota_and_organizer_override(self) -> None:
        self.limits(default_booth_quota_mb=1)
        album = self.new_album()
        self.reserve(album, master=600_000)
        error = self.reserve(self.new_album("Other"), master=600_000, status=409)  # counts every album of the brand
        self.assertIn("0.4 MB left of 1.0 MB", error["error"])

        quota = f"/api/organizer/storage/brands/{KITSUNE_BRAND}"
        self.call("PATCH", quota, json={"storage_quota_mb": 2}, status=403)
        saved = self.call("PATCH", quota, user=ORGANIZER, json={"storage_quota_mb": 2})
        self.assertEqual((saved["storage_quota_mb"], saved["quota_bytes"]), (2, 2 * MB))
        self.reserve(album, master=600_000)

        self.call("PATCH", quota, user=ORGANIZER, json={"storage_quota_mb": None})
        self.reserve(album, master=600_000, status=409)
        self.assertEqual(self.call("GET", self.albums_path())["usage"]["quota_bytes"], MB)

    def test_global_ceiling_stops_every_booth(self) -> None:
        self.assertEqual(self.storage.storage_settings().max_storage_bytes, 9_500_000_000)
        self.limits(max_storage_bytes=1000)
        self.reserve(self.new_album(), master=868, preview=32)
        pixel = self.albums_path(booth=PIXEL_BOOTH)
        album = self.call("POST", pixel, user=PIXEL_NEKO, json={"title": "Neko"}, status=201)["album"]["id"]
        path = self.albums_path(album, "photos", booth=PIXEL_BOOTH)
        error = self.call("POST", path, user=PIXEL_NEKO, json=self.photo_request(master=69), status=507)
        self.assertIn("storage is full", error["error"])
        self.call("POST", path, user=PIXEL_NEKO, json=self.photo_request(master=68), status=201)  # exactly full

    def test_parallel_uploads_cannot_overshoot_the_quota(self) -> None:
        from concurrent.futures import ThreadPoolExecutor

        self.limits(default_booth_quota_mb=1)
        album = self.new_album()
        self.user_id = KITSUNE
        path = self.albums_path(album, "photos")
        body = self.photo_request(master=300_000)
        with ThreadPoolExecutor(max_workers=8) as pool:
            codes = list(pool.map(lambda _: self.client.post(path, json=body).status_code, range(8)))
        self.assertEqual(sorted(codes), [201] * 3 + [409] * 5)

    def test_organizer_overview_has_sizes_but_no_photos(self) -> None:
        self.add_photo(self.new_album())
        self.call("GET", "/api/organizer/storage", status=403)
        overview = self.call("GET", "/api/organizer/storage", user=ORGANIZER)
        self.assertEqual((overview["used_bytes"], overview["max_bytes"]), (96, 9_500_000_000))
        top = overview["brands"][0]
        self.assertEqual((top["brand_name"], top["used_bytes"], top["photo_count"]), ("Kitsune Ink Studio", 96, 1))
        self.assertEqual(top["active_booth_numbers"], ["A-01"])
        self.assertEqual(len(overview["brands"]), self.sql("SELECT COUNT(*)::INT AS n FROM public.tenants")[0]["n"])
        self.assertNotIn("Fox Shrine Set", json.dumps(overview))
        self.call("GET", self.albums_path(), user=ORGANIZER, status=403)

    # --------------------------------------------------------- unlock and revoke
    def test_direct_purchase_unlocks_and_void_revokes(self) -> None:
        album = self.new_album()
        photo = self.add_photo(album)
        item = self.sell_album_as(album)
        buyer, stranger = self.visitor(), self.visitor("Stranger")
        self.assertEqual(self.packs(buyer["user"]), [])

        sale = self.checkout(item, buyer, tx="tx-pack-1")
        self.assertEqual(sale["unlocked_albums"], [{"album_id": album, "title": "Fox Shrine Set"}])
        replay = self.checkout(item, buyer, tx="tx-pack-1")
        self.assertEqual(replay["unlocked_albums"], sale["unlocked_albums"])

        pack = self.packs(buyer["user"])[0]
        self.assertEqual(
            (pack["album_id"], pack["brand_name"], pack["booth_number"], pack["photo_count"], pack["total_size_bytes"]),
            (album, "Kitsune Ink Studio", "A-01", 1, 64),
        )
        self.assertEqual(pack["cover_photo_id"], photo)
        self.assertEqual(self.client.get(pack["cover_preview_url"]).content, webp())
        opened = self.call("GET", f"/api/collection/albums/{album}", user=buyer["user"])
        self.assertEqual([p["id"] for p in opened["photos"]], [photo])
        link = self.call("GET", f"/api/collection/photos/{photo}/download-url", user=buyer["user"])
        download = self.client.get(link["url"])
        self.assertEqual((download.content, link["filename"]), (jpeg(), "fox.jpg"))
        self.assertIn("attachment", download.headers["content-disposition"])
        preview = self.call("GET", f"/api/collection/photos/{photo}/preview-url", user=buyer["user"])
        self.assertEqual(self.client.get(preview["url"]).content, webp())

        protected = [
            f"/api/collection/albums/{album}",
            f"/api/collection/photos/{photo}/preview-url",
            f"/api/collection/photos/{photo}/download-url",
        ]
        for path in protected:
            for user in (stranger["user"], PIXEL_NEKO, ORGANIZER):
                self.call("GET", path, user=user, status=403)
        # The booth itself may open its photos; an unknown id looks like an unpaid one.
        self.call("GET", protected[2], user=KITSUNE)
        self.call("GET", f"/api/collection/photos/{uuid.uuid4()}/download-url", user=buyer["user"], status=403)

        self.void(sale["transaction"]["id"])
        self.assertEqual(self.packs(buyer["user"]), [])
        for path in protected:
            self.call("GET", path, user=buyer["user"], status=403)
        self.assertEqual(self.checkout(item, buyer, tx="tx-pack-1")["unlocked_albums"], [])
        self.assertIsNotNone(self.sql("SELECT revoked_at FROM public.digital_entitlements")[0]["revoked_at"])

    def test_voiding_one_of_two_purchases_keeps_the_pack(self) -> None:
        album = self.new_album()
        self.add_photo(album)
        digital, bundle = self.sell_album_as(album), self.sell_album_as(album, "bundle")
        buyer = self.visitor()
        first = self.checkout(digital, buyer)
        second = self.checkout(bundle, buyer)
        self.assertEqual(len(self.packs(buyer["user"])), 1)
        self.void(first["transaction"]["id"])
        self.assertEqual(len(self.packs(buyer["user"])), 1)
        self.void(second["transaction"]["id"])
        self.assertEqual(self.packs(buyer["user"]), [])

    def test_physical_items_unlock_nothing(self) -> None:
        buyer = self.visitor()
        self.assertEqual(self.checkout(SHIKISHI, buyer)["unlocked_albums"], [])
        self.assertEqual(self.sql("SELECT 1 FROM public.digital_entitlements"), [])

    def test_claim_qr_unlocks_even_after_the_menu_item_changed(self) -> None:
        album = self.new_album()
        photo = self.add_photo(album)
        item = self.sell_album_as(album, "bundle")
        sale = self.checkout(item, None)
        self.assertEqual(sale["unlocked_albums"], [])
        self.assertEqual(self.sql("SELECT 1 FROM public.digital_entitlements"), [])

        self.call("DELETE", f"/api/tenants/{KITSUNE_BRAND}/items/{item}")
        error = self.call("DELETE", self.albums_path(album), status=409)
        self.assertIn("Claim QR", error["error"])

        buyer = self.visitor()
        body = {"claim_token": sale["claim_token"]}
        claimed = self.call("POST", "/api/orders/claim", user=buyer["user"], json=body)
        self.assertEqual(claimed["unlocked_albums"], [{"album_id": album, "title": "Fox Shrine Set"}])
        reopened = self.call("POST", "/api/orders/claim", user=buyer["user"], json=body)
        self.assertEqual((reopened["newly_claimed"], len(reopened["unlocked_albums"])), (False, 1))
        self.call("GET", f"/api/collection/photos/{photo}/download-url", user=buyer["user"])

    def test_revoked_claim_moves_the_pack_to_the_next_claimant(self) -> None:
        album = self.new_album()
        self.add_photo(album)
        sale = self.checkout(self.sell_album_as(album), None)
        sniper, buyer = self.visitor("Sniper"), self.visitor()
        self.call("POST", "/api/orders/claim", user=sniper["user"], json={"claim_token": sale["claim_token"]})
        self.assertEqual(len(self.packs(sniper["user"])), 1)
        order = sale["transaction"]["id"]
        reissued = self.call("POST", f"/api/orders/{order}/revoke-claim")
        self.assertEqual(self.packs(sniper["user"]), [])
        self.call("POST", "/api/orders/claim", user=buyer["user"], json={"claim_token": reissued["claim_token"]})
        self.assertEqual((len(self.packs(buyer["user"])), self.packs(sniper["user"])), (1, []))
        self.void(order)
        self.assertEqual(self.packs(buyer["user"]), [])

    def test_a_sold_pack_cannot_be_deleted(self) -> None:
        album = self.new_album()
        self.add_photo(album)
        item = self.sell_album_as(album)
        self.assertIn("HD Pack", self.call("DELETE", self.albums_path(album), status=409)["error"])
        sale = self.checkout(item, self.visitor())
        self.call("DELETE", f"/api/tenants/{KITSUNE_BRAND}/items/{item}")
        self.assertIn("1 buyer owns", self.call("DELETE", self.albums_path(album), status=409)["error"])
        self.void(sale["transaction"]["id"])
        self.call("DELETE", self.albums_path(album))
        self.assertEqual((self.stored_files(), self.call("GET", self.albums_path())["albums"]), (0, []))

    # --------------------------------------------------------- menu item types
    def test_menu_item_types(self) -> None:
        album = self.new_album()
        items = f"/api/tenants/{KITSUNE_BRAND}/items"
        base = {"item_name": "Pack", "price_idr": 1000}
        self.assertIn(
            "Choose the photo pack", self.call("POST", items, json={**base, "item_type": "digital"}, status=422)["error"]
        )
        plain = self.call("POST", items, json={**base, "digital_album_id": album}, status=201)["item"]
        self.assertEqual((plain["item_type"], plain["digital_album_id"]), ("physical", None))

        path = f"{items}/{plain['id']}"
        self.call("PATCH", path, json={"item_type": "bundle"}, status=422)
        bundle = self.call("PATCH", path, json={"item_type": "bundle", "digital_album_id": album})["item"]
        self.assertEqual((bundle["item_type"], bundle["digital_album_id"]), ("bundle", album))
        self.assertEqual(self.call("PATCH", path, json={"price_idr": 2000})["item"]["digital_album_id"], album)
        self.assertEqual(self.call("PATCH", path, json={"item_type": "digital"})["item"]["digital_album_id"], album)
        self.assertIsNone(self.call("PATCH", path, json={"item_type": "physical"})["item"]["digital_album_id"])

    def test_another_brands_album_cannot_be_sold_or_managed(self) -> None:
        album = self.new_album()
        photo = self.add_photo(album)
        pixel_brand = str(
            self.sql("SELECT tenant_id FROM public.tenant_events WHERE id = %s", (PIXEL_BOOTH,))[0]["tenant_id"]
        )
        self.call(
            "POST",
            f"/api/tenants/{pixel_brand}/items",
            user=PIXEL_NEKO,
            json={"item_name": "Stolen", "price_idr": 1000, "item_type": "digital", "digital_album_id": album},
            status=404,
        )
        for method, path, body in (
            ("GET", self.albums_path(album), None),
            ("DELETE", self.albums_path(album, "photos", photo), None),
            ("POST", self.albums_path(album, "photos"), self.photo_request()),
        ):
            self.call(method, path, user=PIXEL_NEKO, json=body, status=403)
            # Through their own booth the album does not exist.
            self.call(method, path.replace(KITSUNE_BOOTH, PIXEL_BOOTH), user=PIXEL_NEKO, json=body, status=404)

    # ------------------------------------------------------------------ privacy
    def test_visitors_never_see_unpaid_packs(self) -> None:
        album = self.new_album("Secret Winter Set")
        photo = self.add_photo(album, "secret-01.jpg")
        self.sell_album_as(album)
        buyer = self.visitor()
        secrets = (album, photo, "Secret Winter Set", "secret-01", "HD Pack", "item_type\":\"digital", "storage_quota_mb")
        paths = (
            "/api/events",
            f"/api/events?event_id={ACTIVE_EVENT}",
            f"/api/events/{ACTIVE_EVENT}",
            "/api/events/public",
            f"/api/events/{ACTIVE_EVENT}/leaderboard",
            f"/api/booths/{KITSUNE_BOOTH}/supporters/public",
            "/api/collection/albums",
        )
        for user in (None, buyer["user"], RIZKY, PIXEL_NEKO):
            for path in paths:
                if user is None and not path.startswith("/api/events"):
                    continue
                self.user_id = user
                response = self.client.get(path)
                for secret in secrets:
                    with self.subTest(user=user, path=path, secret=secret):
                        self.assertNotIn(secret, response.text)
        # The seller's own menu does carry the type and the pack.
        own = self.call("GET", "/api/events")["tenant_items"]
        self.assertIn(album, [i["digital_album_id"] for i in own])

    # ---------------------------------------------------------------- migration
    def test_selling_works_before_migration_015(self) -> None:
        from app.digital import entitlements

        self.sql("DROP TABLE public.digital_entitlements")
        self.sql("ALTER TABLE public.tenant_items DROP COLUMN digital_album_id CASCADE, DROP COLUMN item_type CASCADE")
        self.sql("ALTER TABLE public.transaction_items DROP COLUMN digital_album_id")
        self.sql("ALTER TABLE public.tenants DROP COLUMN storage_quota_mb")
        self.sql("DROP TABLE public.digital_albums, public.digital_album_photos CASCADE")
        with mock.patch.object(entitlements, "_digital_tables_seen", False):
            buyer = self.visitor()
            sale = self.checkout(SHIKISHI, buyer)
            self.assertEqual(sale["unlocked_albums"], [])
            walk_up = self.checkout(SHIKISHI, None)
            self.call("POST", "/api/orders/claim", user=buyer["user"], json={"claim_token": walk_up["claim_token"]})
            self.void(sale["transaction"]["id"])
            items = f"/api/tenants/{KITSUNE_BRAND}/items"
            self.call("POST", items, json={"item_name": "Plain", "price_idr": 1000}, status=201)
            for method, path, user, body in (
                ("GET", "/api/collection/albums", buyer["user"], None),
                ("GET", self.albums_path(), KITSUNE, None),
                ("GET", "/api/organizer/storage", ORGANIZER, None),
                ("POST", items, KITSUNE, {
                    "item_name": "P", "price_idr": 1, "item_type": "digital", "digital_album_id": str(uuid.uuid4()),
                }),
                ("PATCH", f"{items}/{SHIKISHI}", KITSUNE, {
                    "item_type": "digital", "digital_album_id": str(uuid.uuid4()),
                }),
            ):
                error = self.call(method, path, user=user, json=body, status=503)
                self.assertIn("015_phase17b_digital_photo_packs.sql", error["error"])

        # Applying the real migration brings everything back, twice in a row.
        migration = (SQL_DIR / "migrations" / "015_phase17b_digital_photo_packs.sql").read_text(encoding="utf-8")
        for _ in range(2):
            with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
                conn.execute(migration)
        album = self.new_album()
        self.add_photo(album)
        self.checkout(self.sell_album_as(album), buyer)
        self.assertEqual(len(self.packs(buyer["user"])), 1)


if __name__ == "__main__":
    unittest.main()
