"""Phase 22: Booth Setup without an event, on a database that has no events at all.

Everything is addressed by brand (/api/tenants/{tenant_id}/...). A brand belongs
to exactly one account: other sellers, organizers and visitors get a 403.
"""

from __future__ import annotations

import dataclasses
import tempfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

from live_db import ACTIVE_EVENT, KITSUNE, KITSUNE_BOOTH, KITSUNE_BRAND, ORGANIZER, PIXEL_NEKO, LiveDbCase

JPEG = b"\xff\xd8\xff\xe0" + b"j" * 60
WEBP = b"RIFF\x40\x00\x00\x00WEBPVP8 " + b"w" * 16


class BrandSetupDbTests(LiveDbCase):
    def setUp(self) -> None:
        super().setUp()
        from app.digital import storage, uploads

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        local = dataclasses.replace(storage.settings.storage, backend="local", local_dir=Path(folder.name))
        for patcher in (
            mock.patch.object(storage, "settings", dataclasses.replace(storage.settings, storage=local)),
            mock.patch.object(uploads, "pool", SimpleNamespace(connection=self.request_conn)),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def new_seller(self, name: str = "Zero Event Studio") -> SimpleNamespace:
        seller = self.newcomer()
        brand = self.call("POST", "/api/tenants", seller.id, 201, json={"brand_name": name})["tenant"]
        return SimpleNamespace(id=seller.id, brand=brand["id"], path=f"/api/tenants/{brand['id']}")

    def no_events(self) -> None:
        self.sql("DELETE FROM public.events")
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM public.events")[0]["n"], 0)

    def add_photo(self, seller: SimpleNamespace, album: str) -> str:
        photos = f"{seller.path}/albums/{album}/photos"
        body = {
            "filename": "fox.jpg", "mime_type": "image/jpeg", "width": 40, "height": 60,
            "master_size_bytes": len(JPEG), "preview_size_bytes": len(WEBP),
        }
        intent = self.call("POST", photos, seller.id, 201, json=body)
        for upload, data in ((intent["master_upload"], JPEG), (intent["preview_upload"], WEBP)):
            stored = self.client.put(upload["url"], content=data, headers=upload["headers"])
            self.assertEqual(stored.status_code, 200, stored.text)
        self.call("POST", f"{photos}/{intent['photo_id']}/complete", seller.id)
        return intent["photo_id"]

    # ------------------------------------------------------------------ no event
    def test_catalog_without_any_event(self) -> None:
        self.no_events()
        seller = self.new_seller()
        item = self.call(
            "POST", f"{seller.path}/items", seller.id, 201,
            json={"item_name": "Sticker Pack", "price_idr": 1_500_000, "stock_qty": 5},
        )["item"]
        boot = self.call("GET", "/api/events", seller.id)
        self.assertEqual(boot["events"], [])
        self.assertEqual([t["id"] for t in boot["tenants"]], [seller.brand])
        self.assertEqual([(i["id"], i["price_idr"], i["stock_qty"]) for i in boot["tenant_items"]], [(item["id"], 1_500_000, 5)])

        changed = self.call(
            "PATCH", f"{seller.path}/items/{item['id']}", seller.id, json={"price_idr": 20_000, "stock_qty": None}
        )["item"]
        self.assertEqual((changed["price_idr"], changed["stock_qty"]), (20_000, None))
        self.call("DELETE", f"{seller.path}/items/{item['id']}", seller.id)
        self.assertEqual(self.call("GET", "/api/events", seller.id)["tenant_items"], [])

    def test_brand_profile_without_any_event(self) -> None:
        self.no_events()
        seller = self.new_seller()
        saved = self.call(
            "PATCH", seller.path, seller.id, json={"brand_name": " Fox Den ", "description": "Prints", "social_handle": "@fox"}
        )["tenant"]
        self.assertEqual((saved["brand_name"], saved["description"], saved["social_handle"]), ("Fox Den", "Prints", "@fox"))
        # Only what was sent changes.
        self.assertEqual(self.call("PATCH", seller.path, seller.id, json={"description": "Zines"})["tenant"]["brand_name"], "Fox Den")
        self.assertEqual([t["description"] for t in self.call("GET", "/api/events", seller.id)["tenants"]], ["Zines"])
        # The same validation as inside an event.
        for bad in ({"brand_name": "x"}, {"qris_payload": "not a qris"}, {"default_stamp_image_url": "javascript:alert(1)"}):
            with self.subTest(bad):
                self.call("PATCH", seller.path, seller.id, 422, json=bad)
        self.call("POST", "/api/tenants", seller.id, 201, json={"brand_name": "Second Brand"})
        self.call("PATCH", seller.path, seller.id, 409, json={"brand_name": "second brand"})

    def test_fanmeet_defaults_without_any_event(self) -> None:
        self.no_events()
        seller = self.new_seller()
        path = f"{seller.path}/supporters/settings"
        fresh = self.call("GET", path, seller.id)
        self.assertEqual((fresh["supporter_board_visibility"], fresh["fanmeet_goal"], fresh["uses_default_tiers"]), ("private", None, True))
        change = {
            "supporter_board_visibility": "top10",
            "fanmeet_goal": {"target_idr": 3_000_000, "label": "Group pose"},
            "supporter_tiers": [{"name": "Fan", "min_spend_idr": 50_000}],
        }
        saved = self.call("PATCH", path, seller.id, json=change)
        self.assertEqual({k: saved[k] for k in change}, change)
        self.assertEqual(self.call("GET", path, seller.id), saved)
        self.call("PATCH", path, seller.id, 422, json={})

    def test_photo_packs_without_any_event(self) -> None:
        self.no_events()
        seller = self.new_seller()
        albums = f"{seller.path}/albums"
        self.assertEqual(self.call("GET", albums, seller.id)["albums"], [])
        album = self.call("POST", albums, seller.id, 201, json={"title": "Shrine"})["album"]["id"]
        first, second = self.add_photo(seller, album), self.add_photo(seller, album)
        detail = self.call("PUT", f"{albums}/{album}/photos/order", seller.id, json={"photo_ids": [second, first]})
        self.assertEqual([p["id"] for p in detail["photos"]], [second, first])
        self.assertEqual(detail["usage"]["used_bytes"], 2 * (len(JPEG) + len(WEBP)))
        self.assertEqual(
            self.call("PATCH", f"{albums}/{album}", seller.id, json={"title": "Dawn"})["album"]["title"], "Dawn"
        )
        item = self.call(
            "POST", f"{seller.path}/items", seller.id, 201,
            json={"item_name": "HD Pack", "price_idr": 90_000, "item_type": "digital", "digital_album_id": album},
        )["item"]["id"]
        self.call("DELETE", f"{albums}/{album}", seller.id, 409)  # still on the menu
        self.call("DELETE", f"{seller.path}/items/{item}", seller.id)
        self.call("DELETE", f"{albums}/{album}/photos/{first}", seller.id)
        self.call("DELETE", f"{albums}/{album}", seller.id)
        self.assertEqual(self.call("GET", albums, seller.id)["usage"]["used_bytes"], 0)

    def test_upload_limits_are_the_same(self) -> None:
        seller = self.new_seller()
        album = self.call("POST", f"{seller.path}/albums", seller.id, 201, json={"title": "Big"})["album"]["id"]
        photo = {
            "filename": "a.jpg", "mime_type": "image/jpeg", "width": 9, "height": 9,
            "master_size_bytes": 900_000, "preview_size_bytes": 200_000,
        }
        self.sql("UPDATE public.tenants SET storage_quota_mb = 1 WHERE id = %s", (seller.brand,))
        self.call("POST", f"{seller.path}/albums/{album}/photos", seller.id, 409, json=photo)
        self.call(
            "POST", f"{seller.path}/albums/{album}/photos", seller.id, 413, json={**photo, "master_size_bytes": 10**9}
        )

    # ---------------------------------------------------------- the event agrees
    def test_an_event_booth_shows_the_same_setup(self) -> None:
        brand, booth = f"/api/tenants/{KITSUNE_BRAND}", f"/api/booths/{KITSUNE_BOOTH}"
        number = self.sql("SELECT booth_number FROM public.tenant_events WHERE id = %s", (KITSUNE_BOOTH,))[0]["booth_number"]
        self.call("PATCH", brand, KITSUNE, json={"brand_name": "Kitsune Reborn", "booth_number": "Z-99"})
        album = self.call("POST", f"{brand}/albums", KITSUNE, 201, json={"title": "From Profile"})["album"]["id"]
        self.settings(supporter_board_visibility="top3")

        scope = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", KITSUNE)
        self.assertIn("Kitsune Reborn", [t["brand_name"] for t in scope["tenants"]])
        # A booth number is the event's business.
        self.assertEqual([b["booth_number"] for b in scope["tenant_events"] if b["id"] == KITSUNE_BOOTH], [number])
        self.assertIn(album, [a["id"] for a in self.call("GET", f"{booth}/albums", KITSUNE)["albums"]])
        self.assertEqual(
            self.call("GET", f"{brand}/supporters/settings", KITSUNE)["supporter_board_visibility"], "top3"
        )

    # ------------------------------------------------------------------ whose brand
    def test_only_the_owner_gets_in(self) -> None:
        visitor = self.newcomer()
        path = f"/api/tenants/{KITSUNE_BRAND}"
        item = self.sql("SELECT id FROM public.tenant_items WHERE tenant_id = %s LIMIT 1", (KITSUNE_BRAND,))[0]["id"]
        calls: list[tuple[str, str, Any]] = [
            ("PATCH", path, {"brand_name": "Mine now"}),
            ("GET", f"{path}/supporters/settings", None),
            ("PATCH", f"{path}/supporters/settings", {"supporter_board_visibility": "top20"}),
            ("GET", f"{path}/albums", None),
            ("POST", f"{path}/albums", {"title": "Mine"}),
        ]
        menu = [
            ("POST", f"{path}/items", {"item_name": "Free", "price_idr": 1}),
            ("PATCH", f"{path}/items/{item}", {"price_idr": 1}),
            ("DELETE", f"{path}/items/{item}", None),
        ]
        before = self.sql("SELECT * FROM public.tenants ORDER BY id"), self.sql("SELECT * FROM public.tenant_items ORDER BY id")
        for user, attempts in ((visitor.id, calls + menu), (PIXEL_NEKO, calls + menu), (ORGANIZER, calls)):
            for method, url, body in attempts:
                with self.subTest(f"{method} {url}", user=user):
                    self.call(method, url, user, 403, json=body)
        for method, url, body in calls + menu:
            self.call(method, url, None, 401, json=body)
        after = self.sql("SELECT * FROM public.tenants ORDER BY id"), self.sql("SELECT * FROM public.tenant_items ORDER BY id")
        self.assertEqual(before, after)
        # Another seller never sees this menu either.
        seen = self.call("GET", "/api/events", PIXEL_NEKO)["tenant_items"]
        self.assertNotIn(KITSUNE_BRAND, {i["tenant_id"] for i in seen})

    def test_unknown_brands_and_foreign_albums(self) -> None:
        seller = self.new_seller()
        for unknown in ("00000000-0000-4000-8000-00000000dead", "not-a-uuid"):
            self.call("GET", f"/api/tenants/{unknown}/albums", seller.id, 404)
            self.call("PATCH", f"/api/tenants/{unknown}", seller.id, 404, json={"brand_name": "Ghost"})
        foreign = self.sql(
            "INSERT INTO public.digital_albums (tenant_id, title) VALUES (%s, 'Private') RETURNING id", (KITSUNE_BRAND,)
        )[0]["id"]
        for method in ("GET", "DELETE"):
            self.call(method, f"{seller.path}/albums/{foreign}", seller.id, 404)
