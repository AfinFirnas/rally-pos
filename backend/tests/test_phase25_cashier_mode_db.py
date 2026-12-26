"""Phase 25 over HTTP on a real database: locking a device to Cashier Mode, what
a locked device can and cannot do, unlocking it, and migration 021."""

from __future__ import annotations

import datetime as dt
import json
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import Any
from unittest import mock

import httpx
import jwt
from fastapi import HTTPException

from app import config, limits
from app.identity import cashier, tokens
from app.identity.passwords import hash_password
from app.routers import live
from live_db import (
    ACTIVE_EVENT, ARCHIVED_EVENT, KITSUNE, KITSUNE_BOOTH, KITSUNE_BRAND, ORGANIZER, PIXEL_BOOTH, SQL_DIR,
    TEST_DB_URL, VOID_PIN, LiveDbCase,
)
from test_security_whitebox import PUBLIC_ROUTES, all_routes, fill

MIGRATION_021 = SQL_DIR / "migrations" / "021_phase25_cashier_mode.sql"
LOCK, UNLOCK, ME = "/api/auth/cashier-lock", "/api/auth/cashier-unlock", "/api/auth/me"
PIN, WRONG = "4821", "0000"
PASSWORD = "correct-horse-9"
ARCHIVED_BOOTH_SALES = "SELECT id FROM public.tenant_events WHERE event_id = %s AND tenant_id = %s"

# Everything a booth helper's device may call. Any other route is refused.
CASHIER_ROUTES = {
    "GET /api/auth/me",
    "POST /api/auth/cashier-unlock",
    "GET /api/events",
    "GET /api/events/{event_id}",
    "GET /api/events/{event_id}/stream",
    "GET /api/events/{event_id}/participants/search",
    "GET /api/events/{event_id}/participants/lookup",
    "POST /api/pos/checkout",
    "POST /api/pos/reverse",
    "POST /api/orders/{order_id}/revoke-claim",
    "GET /api/booths/{booth_id}/supporters",
    "PATCH /api/booths/{booth_id}/supporters/{buyer_user_id}/perk",
}
# Public answers that also look at who is asking.
PERSONAL_PUBLIC_ROUTES = {"GET /api/events/{event_id}/leaderboard", "POST /api/auth/logout"}


class CashierCase(LiveDbCase):
    def setUp(self) -> None:
        super().setUp()
        # The live stream takes its connections from the pool itself.
        pool = mock.patch.object(live, "pool", SimpleNamespace(connection=lambda timeout: self.request_conn()))
        pool.start()
        self.addCleanup(pool.stop)
        self.sql("DELETE FROM public.rate_limits")
        self.sql("UPDATE public.users SET password_hash = %s WHERE id = %s", (hash_password(PASSWORD), KITSUNE))

    # ------------------------------------------------------------------ helpers
    def full_token(self, user: str = KITSUNE) -> str:
        return tokens.create_access_token({"id": user, "email": "x@test.local"})

    def request(self, token: str, method: str, path: str, **kwargs: Any) -> httpx.Response:
        headers = {"Authorization": f"Bearer {token}", **kwargs.pop("headers", {})}
        return self.client.request(method, path, headers=headers, **kwargs)

    def ask(self, token: str, method: str, path: str, status: int = 200, **kwargs: Any) -> Any:
        response = self.request(token, method, path, **kwargs)
        self.assertEqual(response.status_code, status, f"{method} {path}: {response.text}")
        return response.json()

    def refused(self, token: str, method: str, path: str, **kwargs: Any) -> None:
        body = self.ask(token, method, path, 403, **kwargs)
        self.assertEqual(body["code"], "CASHIER_MODE_LOCKED", f"{method} {path}: {body}")

    def lock(self, pin: str = PIN, user: str = KITSUNE, event: str = ACTIVE_EVENT) -> str:
        """The cashier token of a freshly locked device."""
        return self.ask(self.full_token(user), "POST", LOCK, json={"event_id": event, "pin": pin})["token"]

    def order(self, qr: str | None = None, **changes: Any) -> dict[str, Any]:
        return {
            "client_tx_id": f"tx-{uuid.uuid4()}", "event_id": ACTIVE_EVENT, "tenant_event_id": KITSUNE_BOOTH,
            "buyer_qr_code": qr, "actual_amount_idr": 50_000, "items": None, **changes,
        }

    def assert_no_totals(self, answer: dict[str, Any]) -> None:
        booth = answer["tenant_event"]
        self.assertEqual((booth["event_sales_idr"], booth["unique_stamps_count"], booth["total_buyers"]), (0, 0, 0))
        if answer.get("participant"):
            seen = answer["participant"]
            self.assertEqual((seen["actual_spent_idr"], seen["leaderboard_idr"]), (0, 0))
            self.assertIsNone(seen["total_spend_idr"])
            self.assertIsNone(seen["gap_to_next_rank_idr"])

    def locks(self) -> list[dict[str, Any]]:
        return self.sql("SELECT * FROM public.cashier_mode_locks ORDER BY created_at")

    def archived_booth(self) -> str:
        return str(self.sql(ARCHIVED_BOOTH_SALES, (ARCHIVED_EVENT, KITSUNE_BRAND))[0]["id"])


class LockingTests(CashierCase):
    def test_locking_swaps_the_session(self) -> None:
        full = self.full_token()
        answer = self.ask(full, "POST", LOCK, json={"event_id": ACTIVE_EVENT, "pin": PIN})
        claims = jwt.decode(answer["token"], config.settings.jwt_secret, algorithms=["HS256"])
        self.assertIs(claims["cashier_mode"], True)
        self.assertEqual((claims["cashier_event_id"], claims["cashier_brand_id"]), (ACTIVE_EVENT, KITSUNE_BRAND))
        self.assertNotIn("email", claims)
        self.assertEqual(answer["cashier"]["booth_id"], KITSUNE_BOOTH)
        self.assertEqual(answer["cashier"]["brand_name"], "Kitsune Ink Studio")

        # The full session this device had is over; the new one knows its place.
        self.ask(full, "GET", ME, 401)
        me = self.ask(answer["token"], "GET", ME)
        self.assertEqual(me["cashier"], answer["cashier"])
        self.assertEqual(me["user"]["id"], KITSUNE)
        self.assertEqual((me["user"]["lifetime_sales_idr"], me["user"]["email"], me["user"]["user_qr_code"]), (0, "", ""))
        self.assertIsNone(self.call("GET", ME, KITSUNE)["cashier"])  # another device of the same seller

        (row,) = self.locks()
        self.assertEqual((str(row["user_id"]), row["failed_attempts"], row["locked_until"]), (KITSUNE, 0, None))
        self.assertNotIn(PIN, row["pin_hash"])
        self.assertNotEqual(row["pin_hash"], cashier.hash_pin(str(uuid.uuid4()), PIN))  # the same PIN, another lock

    def test_only_a_seller_with_a_booth_there_can_lock(self) -> None:
        visitor = self.joined().id
        elsewhere = str(uuid.uuid4())
        for user, event in ((visitor, ACTIVE_EVENT), (ORGANIZER, ACTIVE_EVENT), (KITSUNE, elsewhere)):
            with self.subTest(user=user, event=event):
                token = self.full_token(user)
                self.ask(token, "POST", LOCK, 403, json={"event_id": event, "pin": PIN})
                self.ask(token, "GET", ME)  # still signed in
        self.call("POST", LOCK, None, 401, json={"event_id": ACTIVE_EVENT, "pin": PIN})
        self.assertEqual(self.locks(), [])

    def test_the_pin_is_exactly_four_digits(self) -> None:
        token = self.full_token()
        for pin in ("", "123", "12345", "12a4", " 1234", "1234\n", "\u0661\u0662\u0663\u0664", 1234, None):
            with self.subTest(pin=pin):
                self.ask(token, "POST", LOCK, 422, json={"event_id": ACTIVE_EVENT, "pin": pin})
        self.ask(token, "POST", LOCK, 422, json={"event_id": "x", "pin": PIN})
        self.ask(token, "GET", ME)

    def test_an_organizer_loses_their_powers_while_locked(self) -> None:
        self.sql("INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'organizer')", (KITSUNE,))
        self.call("GET", "/api/organizer/ledger", KITSUNE)
        locked = self.lock()
        self.refused(locked, "GET", "/api/organizer/ledger")
        self.assertEqual(self.ask(locked, "GET", ME)["user"]["roles"], ["buyer", "merchant"])
        # Their own voids are free of a PIN. A helper's never are.
        sale = self.ask(locked, "POST", "/api/pos/checkout", json=self.order())["transaction"]["id"]
        self.ask(locked, "POST", "/api/pos/reverse", 403, json={"transaction_id": sale})

    def test_claims_alone_open_nothing(self) -> None:
        """A cashier session without its row, or naming another one, is no session."""
        locked = self.lock()
        claims = jwt.decode(locked, config.settings.jwt_secret, algorithms=["HS256"])
        for change in (
            {"cashier_lock_id": str(uuid.uuid4())}, {"cashier_lock_id": "x"}, {"cashier_lock_id": None},
            {"cashier_event_id": ARCHIVED_EVENT}, {"cashier_brand_id": str(uuid.uuid4())}, {"cashier_mode": False,
            "cashier_lock_id": None}, {"sub": ORGANIZER},
        ):
            with self.subTest(change):
                forged = jwt.encode({**claims, **change}, config.settings.jwt_secret, algorithm="HS256")
                self.ask(forged, "GET", ME, 401)
        only_a_trace = {k: v for k, v in claims.items() if k not in ("cashier_mode", "cashier_lock_id")}
        self.ask(jwt.encode(only_a_trace, config.settings.jwt_secret, algorithm="HS256"), "GET", ME, 401)

    def test_losing_the_booth_or_changing_the_password_ends_the_session(self) -> None:
        locked = self.lock()
        self.sql("UPDATE public.cashier_mode_locks SET expires_at = NOW() - INTERVAL '1 second'")
        self.ask(locked, "GET", ME, 401)
        locked = self.lock()  # sweeps the expired one
        self.assertEqual(len(self.locks()), 1)
        self.sql("UPDATE public.tenants SET owner_user_id = %s WHERE id = %s", (ORGANIZER, KITSUNE_BRAND))
        self.ask(locked, "GET", ME, 401)
        self.sql("UPDATE public.tenants SET owner_user_id = %s WHERE id = %s", (KITSUNE, KITSUNE_BRAND))
        self.ask(locked, "GET", ME)
        self.sql(
            "UPDATE public.users SET tokens_valid_after = %s WHERE id = %s",
            (dt.datetime.now(dt.timezone.utc) + dt.timedelta(seconds=5), KITSUNE),
        )
        self.ask(locked, "GET", ME, 401)
        self.sql("UPDATE public.users SET tokens_valid_after = NULL WHERE id = %s", (KITSUNE,))
        self.sql("DELETE FROM public.tenant_events WHERE id = %s", (KITSUNE_BOOTH,))
        self.ask(locked, "GET", ME, 401)
        self.assertEqual(self.locks(), [])


class LockedDeviceTests(CashierCase):
    def test_every_other_route_is_refused(self) -> None:
        """New routes are closed to a locked device until somebody opens them on purpose."""
        locked = self.lock()
        routes = {f"{method} {path}" for method, path in all_routes()}
        self.assertLessEqual(CASHIER_ROUTES | PERSONAL_PUBLIC_ROUTES, routes, "a listed route no longer exists")
        closed = (routes - CASHIER_ROUTES - PUBLIC_ROUTES) | PERSONAL_PUBLIC_ROUTES
        self.assertGreater(len(closed), 40)
        for route in sorted(closed):
            method, path = route.split(" ")
            for value in (str(uuid.uuid4()), KITSUNE_BOOTH, KITSUNE_BRAND, ACTIVE_EVENT):
                with self.subTest(route, value=value):
                    self.refused(locked, method, fill(path, value))
        self.ask(locked, "GET", ME)  # refusals change nothing

    def test_what_the_seller_cares_about_most_is_closed(self) -> None:
        """The same rule, spelled out with requests that work before locking."""
        booth, brand = f"/api/booths/{KITSUNE_BOOTH}", f"/api/tenants/{KITSUNE_BRAND}"
        item = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", KITSUNE)["tenant_items"][0]["id"]
        qris = "00020101021126570011ID.DANA.WWW011893600915"
        before = self.sql("SELECT * FROM public.tenants WHERE id = %s", (KITSUNE_BRAND,))
        locked = self.lock()
        for method, path, body in (
            ("GET", f"{booth}/analytics", None),
            ("PATCH", booth, {"qris_payload": qris}),
            ("PATCH", booth, {"booth_number": "Z-99"}),
            ("PATCH", brand, {"qris_payload": qris}),
            ("POST", f"{brand}/items", {"item_name": "Fake", "price_idr": 1}),
            ("PATCH", f"{brand}/items/{item}", {"price_idr": 1}),
            ("DELETE", f"{brand}/items/{item}", None),
            ("POST", f"{booth}/albums", {"title": "Mine now"}),
            ("PATCH", f"{booth}/supporters/settings", {"supporter_board_visibility": "top20"}),
            ("PATCH", ME, {"username": "Helper"}),
            ("PATCH", "/api/auth/view-mode", {"active_view_mode": "buyer"}),
            ("POST", "/api/auth/change-password", {"current_password": PASSWORD, "new_password": "helper-pass-1"}),
            ("POST", "/api/auth/logout", None),
            ("POST", LOCK, {"event_id": ACTIVE_EVENT, "pin": "1111"}),
            ("GET", "/api/organizer/ledger", None),
            ("POST", "/api/tenants", {"brand_name": "Another Brand"}),
        ):
            with self.subTest(f"{method} {path}", body=body):
                self.refused(locked, method, path, **({"json": body} if body is not None else {}))
        self.assertEqual(self.sql("SELECT * FROM public.tenants WHERE id = %s", (KITSUNE_BRAND,)), before)
        self.ask(locked, "GET", ME)  # not signed out by trying to

    def test_other_events_and_booths_are_closed(self) -> None:
        locked, old_booth = self.lock(), self.archived_booth()
        fan = self.joined()
        mine = self.sale(fan.qr, 40_000, booth=PIXEL_BOOTH)["transaction"]["id"]
        old_sale = self.sql("SELECT id FROM public.transactions WHERE tenant_event_id = %s LIMIT 1", (old_booth,))[0]["id"]
        for method, path, body in (
            ("GET", f"/api/events?event_id={ARCHIVED_EVENT}", None),
            ("GET", f"/api/events/{ARCHIVED_EVENT}", None),
            ("GET", f"/api/events/{ARCHIVED_EVENT}/participants/search?q=riz", None),
            ("GET", f"/api/events/{ARCHIVED_EVENT}/participants/lookup?code={fan.qr}", None),
            ("GET", f"/api/events/{ARCHIVED_EVENT}/stream", None),
            ("GET", f"/api/booths/{old_booth}/supporters", None),
            ("GET", f"/api/booths/{PIXEL_BOOTH}/supporters", None),
            ("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters?scope=all_time", None),
            ("PATCH", f"/api/booths/{old_booth}/supporters/{fan.id}/perk", {"perk_claimed": True}),
            ("PATCH", f"/api/booths/{KITSUNE_BOOTH}/supporters/{fan.id}/perk?scope=all_time", {"perk_claimed": True}),
            ("POST", "/api/pos/checkout", self.order(event_id=ARCHIVED_EVENT, tenant_event_id=old_booth)),
            ("POST", "/api/pos/checkout", self.order(tenant_event_id=PIXEL_BOOTH)),
            ("POST", "/api/pos/checkout", self.order(event_id="nonsense")),
            # The seller's own sale at another event: theirs, but not this device's.
            ("POST", "/api/pos/reverse", {"transaction_id": str(old_sale), "admin_void_pin": "882024"}),
            ("POST", f"/api/orders/{old_sale}/revoke-claim", None),
        ):
            with self.subTest(f"{method} {path}"):
                self.refused(locked, method, path, **({"json": body} if body is not None else {}))
        # Somebody else's sale is refused for that, as always.
        self.ask(locked, "POST", "/api/pos/reverse", 403, json={"transaction_id": mine, "admin_void_pin": VOID_PIN})

    def test_a_helper_can_sell_and_reissue_and_void(self) -> None:
        locked, fan = self.lock(), self.newcomer()
        cash = self.ask(locked, "POST", "/api/pos/checkout", json=self.order(fan.qr))
        self.assertEqual(cash["transaction"]["actual_amount_idr"], 50_000)  # one sale is no secret
        self.assert_no_totals(cash)
        walk_up = self.ask(locked, "POST", "/api/pos/checkout", json=self.order())
        self.assert_no_totals(walk_up)
        self.assertTrue(walk_up["claim_token"])

        tx = walk_up["transaction"]["id"]
        self.claim(walk_up["claim_token"], self.newcomer().id)
        again = self.ask(locked, "POST", f"/api/orders/{tx}/revoke-claim")
        self.assert_no_totals(again)
        self.assertNotEqual(again["claim_token"], walk_up["claim_token"])

        self.ask(locked, "POST", "/api/pos/reverse", 403, json={"transaction_id": tx, "admin_void_pin": "999999"})
        self.ask(locked, "POST", "/api/pos/reverse", 403, json={"transaction_id": tx})
        voided = self.ask(locked, "POST", "/api/pos/reverse", json={"transaction_id": tx, "admin_void_pin": VOID_PIN})
        self.assertEqual(voided["transaction"]["status"], "voided")
        self.assert_no_totals(voided)
        # Hidden from the helper, not from the books.
        (booth,) = self.sql("SELECT event_sales_idr FROM public.tenant_events WHERE id = %s", (KITSUNE_BOOTH,))
        self.assertEqual(booth["event_sales_idr"], 2_120_000 + 50_000)
        self.assert_rollups_match_the_sales()

    def test_a_repeated_checkout_does_not_leak_totals_either(self) -> None:
        """The stored answer may be from before the device was locked."""
        fan, order, key = self.newcomer(), None, {"Idempotency-Key": uuid.uuid4().hex}
        order = self.order(fan.qr)
        first = self.ask(self.full_token(), "POST", "/api/pos/checkout", json=order, headers=key)
        self.assertGreater(first["tenant_event"]["event_sales_idr"], 0)
        locked = self.lock()
        replay = self.request(locked, "POST", "/api/pos/checkout", json=order, headers=key)
        self.assertEqual((replay.status_code, replay.headers.get("Idempotent-Replayed")), (200, "true"))
        self.assertEqual(replay.json()["transaction"], first["transaction"])
        self.assert_no_totals(replay.json())
        self.assert_no_totals(self.ask(locked, "POST", "/api/pos/checkout", json=order))  # by client_tx_id
        # And the other way round: the seller gets the real figures.
        order, key = self.order(fan.qr), {"Idempotency-Key": uuid.uuid4().hex}
        self.ask(locked, "POST", "/api/pos/checkout", json=order, headers=key)
        seller = self.ask(self.full_token(), "POST", "/api/pos/checkout", json=order, headers=key)
        self.assertGreater(seller["tenant_event"]["event_sales_idr"], first["tenant_event"]["event_sales_idr"])

    def test_visitor_lookup_works_without_their_totals(self) -> None:
        locked, fan = self.lock(), self.newcomer("Cashier Fan")
        self.sale(fan.qr, 70_000)
        found = self.ask(locked, "GET", f"/api/events/{ACTIVE_EVENT}/participants/search?q=cashier")["results"]
        self.assertEqual([hit["username"] for hit in found], ["Cashier Fan"])
        self.assertEqual(self.ask(locked, "GET", f"/api/events/{ACTIVE_EVENT}/participants/search?q=ca")["results"], [])
        scanned = self.ask(locked, "GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={fan.qr}")
        self.assertEqual(scanned["username"], "Cashier Fan")
        for seen in (found[0]["participant"], scanned["participant"]):
            self.assertIsNone(seen["total_spend_idr"])
            self.assertEqual(seen["actual_spent_idr"], 0)
        # The seller's own pass is not the helper's: found by name, it keeps its code.
        self.sale(self.sql("SELECT user_qr_code FROM public.users WHERE id = %s", (KITSUNE,))[0]["user_qr_code"], 30_000,
                  booth=PIXEL_BOOTH)
        (own,) = self.ask(locked, "GET", f"/api/events/{ACTIVE_EVENT}/participants/search?q=kitsuneink")["results"]
        self.assertEqual((own["participant"]["qr_code"], own["participant"]["actual_spent_idr"]), ("", 0))

    def test_the_booths_data_comes_without_its_income(self) -> None:
        for _ in range(30):
            self.sale(None, 10_000)
        fan = self.joined()
        brand = {"qris_payload": self.sql("SELECT qris_payload FROM public.tenants WHERE id = %s", (KITSUNE_BRAND,))[0][
            "qris_payload"]}
        self.sql("UPDATE public.tenant_items SET is_active = FALSE WHERE item_name = 'Holo Sticker Pack'")
        locked = self.lock()
        for path in ("/api/events", f"/api/events?event_id={ACTIVE_EVENT.upper()}"):
            data = self.ask(locked, "GET", path)
            with self.subTest(path):
                self.assertEqual([e["id"] for e in data["events"]], [ACTIVE_EVENT])
                self.assertEqual((data["events"][0]["admin_void_pin"], data["events"][0]["created_by"]), ("", None))
                self.assertEqual([t["id"] for t in data["tenants"]], [KITSUNE_BRAND])
                self.assertEqual(data["tenants"][0]["qris_payload"], brand["qris_payload"])
                self.assertEqual([b["id"] for b in data["tenant_events"]], [KITSUNE_BOOTH])
                self.assert_no_totals({"tenant_event": data["tenant_events"][0]})
                self.assertEqual({i["tenant_id"] for i in data["tenant_items"]}, {KITSUNE_BRAND})
                self.assertNotIn("Holo Sticker Pack", [i["item_name"] for i in data["tenant_items"]])
                self.assertEqual((data["ticket_uids"], data["meetups"]), ([], []))
                # The latest orders with their amounts, too few to add up to the income.
                self.assertEqual(len(data["transactions"]), 25)
                self.assertEqual({tx["tenant_event_id"] for tx in data["transactions"]}, {KITSUNE_BOOTH})
                self.assertNotIn("claim_token", json.dumps(data["transactions"]))
                self.assertEqual([p["user_id"] for p in data["participants"]], [fan.id])
                self.assertIsNone(data["participants"][0]["total_spend_idr"])
                people = {u["id"]: u for u in data["users"]}
                self.assertEqual(set(people), {KITSUNE, fan.id})
                self.assertEqual({u["lifetime_sales_idr"] for u in people.values()}, {0})
                self.assertEqual({u["email"] for u in people.values()}, {""})
        detail = self.ask(locked, "GET", f"/api/events/{ACTIVE_EVENT}")
        self.assertEqual(detail["event"]["name"], "Comifuro Demo")
        self.assert_no_totals({"tenant_event": detail["my_tenant_event"]})
        self.assertEqual([b["id"] for b in detail["tenant_events"]], [KITSUNE_BOOTH])
        total = self.sql("SELECT event_sales_idr FROM public.tenant_events WHERE id = %s", (KITSUNE_BOOTH,))[0]["event_sales_idr"]
        for path in ("/api/events", f"/api/events/{ACTIVE_EVENT}", ME, f"/api/booths/{KITSUNE_BOOTH}/supporters"):
            self.assertNotIn(str(total), self.request(locked, "GET", path).text, path)

    def test_perks_work_without_amounts(self) -> None:
        self.settings(fanmeet_goal={"target_idr": 5_000_000, "label": "Meet and greet"})
        seller = self.call("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters", KITSUNE)
        locked = self.lock()
        path = f"/api/booths/{KITSUNE_BOOTH}/supporters"
        board = self.ask(locked, "GET", path)
        self.assertIsNone(board["settings"])
        self.assertEqual(
            [{k: s[k] for k in ("rank", "display_name", "tier", "perk_claimed", "perk_note")} for s in board["supporters"]],
            [{k: s[k] for k in ("rank", "display_name", "tier", "perk_claimed", "perk_note")} for s in seller["supporters"]],
        )
        self.assertTrue(any(s["tier"] for s in board["supporters"]))
        self.assertEqual(
            {(s["total_spend_idr"], s["transaction_count"], s["items_count"]) for s in board["supporters"]}, {(None, None, None)}
        )
        self.assertGreater(seller["supporters"][0]["total_spend_idr"], 0)

        first = board["supporters"][0]
        saved = self.ask(locked, "PATCH", f"{path}/{first['user_id']}/perk",
                         json={"perk_claimed": not first["perk_claimed"], "perk_note": "Gave the print"})
        self.assertNotIn("total_spend_idr", saved)
        after = self.call("GET", path, KITSUNE)["supporters"][0]
        self.assertEqual((after["perk_claimed"], after["perk_note"]), (not first["perk_claimed"], "Gave the print"))

    def test_the_live_stream_follows_the_lock(self) -> None:
        full = self.full_token()
        locked = self.ask(full, "POST", LOCK, json={"event_id": ACTIVE_EVENT, "pin": PIN})["token"]
        viewer = live._authorize_stream(locked, ACTIVE_EVENT)
        self.assertEqual((viewer.organizer, viewer.booth_ids), (False, frozenset({KITSUNE_BOOTH})))
        self.ask(locked, "POST", UNLOCK, json={"pin": PIN})
        for token in (full, locked):  # an open stream asks again every minute
            with self.assertRaises(HTTPException) as caught:
                live._authorize_stream(token, ACTIVE_EVENT)
            self.assertEqual(caught.exception.status_code, 401)


class UnlockingTests(CashierCase):
    def unlock(self, token: str, status: int = 200, **body: Any) -> Any:
        return self.ask(token, "POST", UNLOCK, status, json=body)

    def end_cooldown(self) -> None:
        self.sql("UPDATE public.cashier_mode_locks SET locked_until = NOW() - INTERVAL '1 second' WHERE locked_until IS NOT NULL")

    def test_the_pin_gives_everything_back(self) -> None:
        locked = self.lock()
        answer = self.unlock(locked, pin=PIN)
        self.assertGreater(answer["user"]["lifetime_sales_idr"], 0)
        self.assertEqual(answer["user"]["email"], "kitsune@demo.id")
        full = answer["token"]
        self.assertIsNone(self.ask(full, "GET", ME)["cashier"])
        self.assertGreater(self.ask(full, "GET", f"/api/booths/{KITSUNE_BOOTH}/analytics")["total_sales_idr"], 0)
        self.assertGreater(len(self.ask(full, "GET", "/api/events")["events"]), 1)
        # The helper's session is over, and there is nothing left to unlock.
        self.ask(locked, "GET", ME, 401)
        self.unlock(locked, 401, pin=PIN)
        self.assertEqual(self.unlock(full, 409, pin=PIN)["code"], "CASHIER_NOT_LOCKED")
        self.assertEqual(self.locks(), [])

    def test_five_wrong_pins_start_a_minute_of_silence(self) -> None:
        locked = self.lock()
        for left in (4, 3, 2, 1):
            wrong = self.unlock(locked, 403, pin=WRONG)
            self.assertEqual((wrong["code"], wrong["attempts_left"]), ("CASHIER_PIN_INVALID", left))
            self.assertEqual(self.locks()[0]["failed_attempts"], 5 - left)
        response = self.request(locked, "POST", UNLOCK, json={"pin": WRONG})
        self.assertEqual((response.status_code, response.json()["code"]), (429, "CASHIER_PIN_COOLDOWN"))
        self.assertEqual(response.headers["Retry-After"], "60")
        wait = self.sql("SELECT EXTRACT(EPOCH FROM locked_until - NOW())::FLOAT8 AS s FROM public.cashier_mode_locks")[0]["s"]
        self.assertTrue(55 < wait <= 60, wait)

        # Not even the right PIN is looked at now, and the device keeps selling.
        silent = self.unlock(locked, 429, pin=PIN)
        self.assertTrue(0 < silent["retry_after_seconds"] <= 60)
        self.ask(locked, "POST", "/api/pos/checkout", json=self.order())
        # Afterwards the count starts again.
        self.end_cooldown()
        self.assertEqual(self.unlock(locked, 403, pin=WRONG)["attempts_left"], 4)
        self.assertEqual((self.locks()[0]["failed_attempts"], self.locks()[0]["locked_until"]), (1, None))
        self.unlock(locked, pin=PIN)

    def test_the_account_password_is_the_way_out(self) -> None:
        locked = self.lock()
        for _ in range(5):
            self.request(locked, "POST", UNLOCK, json={"pin": WRONG})
        self.assertEqual(self.unlock(locked, 403, password="not-this-one")["code"], "CASHIER_PASSWORD_INVALID")
        self.assertEqual(self.unlock(locked, 403, password=PIN)["code"], "CASHIER_PASSWORD_INVALID")
        full = self.unlock(locked, password=PASSWORD)["token"]  # during the PIN's cooldown
        self.ask(full, "GET", f"/api/booths/{KITSUNE_BOOTH}/analytics")
        self.ask(locked, "GET", ME, 401)

    def test_guessing_never_pays_off(self) -> None:
        locked = self.lock()
        with ThreadPoolExecutor(12) as pool:  # all at once
            answers = list(pool.map(lambda _: self.request(locked, "POST", UNLOCK, json={"pin": WRONG}), range(12)))
        self.assertEqual(Counter(r.status_code for r in answers), {403: 4, 429: 8})
        self.assertEqual(self.locks()[0]["failed_attempts"], 5)
        # Patiently, five a minute: the hourly limit ends it. The password still works.
        for _ in range(limits.CASHIER_PIN_HOURLY.max_hits):
            self.end_cooldown()
            last = self.request(locked, "POST", UNLOCK, json={"pin": WRONG})
        self.end_cooldown()
        self.assertEqual(last.status_code, 429)
        self.unlock(locked, 429, pin=PIN)
        self.unlock(locked, password=PASSWORD)

        locked = self.lock()
        codes = [self.request(locked, "POST", UNLOCK, json={"password": f"guess-{n}"}).status_code
                 for n in range(limits.CASHIER_PASSWORD.max_hits + 2)]
        self.assertEqual(Counter(codes), {403: limits.CASHIER_PASSWORD.max_hits, 429: 2})
        self.unlock(locked, 429, password=PASSWORD)
        self.unlock(locked, pin=PIN)

    def test_an_account_without_a_password_is_told_so(self) -> None:
        self.sql("UPDATE public.users SET password_hash = 'OAUTH_KYUUCON' WHERE id = %s", (KITSUNE,))
        locked = self.lock()
        self.assertFalse(self.ask(locked, "GET", ME)["user"]["has_password"])
        self.assertEqual(self.unlock(locked, 400, password="OAUTH_KYUUCON")["code"], "CASHIER_NO_PASSWORD")
        self.unlock(locked, pin=PIN)

    def test_a_request_names_exactly_one_secret(self) -> None:
        locked = self.lock()
        for body in ({}, {"pin": PIN, "password": PASSWORD}, {"pin": "12"}, {"password": ""}, {"pin": PIN, "x": 1}):
            with self.subTest(body):
                self.ask(locked, "POST", UNLOCK, 422, json=body)
        self.assertEqual(self.locks()[0]["failed_attempts"], 0)
        self.call("POST", UNLOCK, None, 401, json={"pin": PIN})

    def test_devices_are_locked_one_by_one(self) -> None:
        till, tablet = self.lock("1111"), self.lock("2222")
        self.unlock(till, 403, pin="2222")
        self.unlock(till, pin="1111")
        self.assertIsNotNone(self.ask(tablet, "GET", ME)["cashier"])


class Migration021Tests(CashierCase):
    def migrate(self) -> list[str]:
        notices: list[str] = []
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.add_notice_handler(lambda n: notices.append(n.message_primary))
            conn.execute(MIGRATION_021.read_text(encoding="utf-8"))
        return notices

    def test_it_builds_the_same_schema_and_runs_twice(self) -> None:
        whole = self.shape()
        locked = self.lock()
        rows = self.locks()
        self.assertIn("Migration 021 verified", self.migrate()[-1])  # on a new database it changes nothing
        self.assertEqual((self.shape(), self.locks()), (whole, rows))
        self.ask(locked, "GET", ME)

        self.sql("DROP TABLE public.cashier_mode_locks")
        for _ in range(2):
            self.assertIn("Migration 021 verified", self.migrate()[-1])
            self.assertEqual(self.shape(), whole)
        self.ask(self.lock(), "GET", ME)

    def test_the_api_runs_before_the_migration(self) -> None:
        locked = self.lock()
        self.sql("DROP TABLE public.cashier_mode_locks")
        full = self.full_token()
        refusal = self.ask(full, "POST", LOCK, 503, json={"event_id": ACTIVE_EVENT, "pin": PIN})
        self.assertIn("021", refusal["message"])
        self.ask(full, "GET", ME)  # still signed in, and selling works
        self.ask(full, "POST", "/api/pos/checkout", json=self.order())
        self.ask(locked, "GET", ME, 401)  # without its row a locked device opens nothing

    def test_it_needs_020(self) -> None:
        self.sql("ALTER TABLE public.email_otp_codes DROP CONSTRAINT chk_email_otp_codes_purpose")
        with self.assertRaises(self.psycopg.errors.RaiseException):
            self.migrate()
