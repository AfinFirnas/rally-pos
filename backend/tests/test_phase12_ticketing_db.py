"""Phase 12 ticket verification wired into check-in, POS, claims and admin (real PostgreSQL).

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

KYUUCON is played by an in-process httpx.MockTransport that checks the Bearer
key and the HMAC signature on every request.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import dataclasses
import hashlib
import hmac
import json
import os
import sys
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from helpers import fake_request  # noqa: E402

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_009 = SQL_DIR / "migrations" / "009_phase12_ticketing_verification.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # owns booth A-01 (Kitsune)
BOOTH_A01 = "30000000-0000-4000-8000-000000000101"
ITEM_SHIKISHI = "50000000-0000-4000-8000-000000000001"  # 75,000

API_KEY = "kyk_test_db_KEY_0123456789abcdef"
SIGNING_SECRET = "kyuu_db_signing_secret_42"
MASTER_KEY = "db-test-master-passphrase-for-ticketing-0001"
ACCEPTED = ["kyuucon-presale-day1", "kyuucon-presale-day2", "kyuucon-presale-2day"]


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


async def public_resolver(host: str, port: int) -> list[str]:
    return ["93.184.215.14"]


class FakeKyuucon:
    """KYUUCON look-alike. Codes: KYC26-OK-*, KYC26-UNPAID-*, KYC26-DAY3-*; else 404."""

    def __init__(self) -> None:
        self.calls = 0
        self.force: tuple[int, str, dict[str, str]] | None = None
        self.bodies: list[dict[str, Any]] = []

    def __call__(self, request):
        import httpx

        self.calls += 1
        headers = {"X-Request-Id": f"req_{self.calls}", "X-RateLimit-Remaining": "50", "X-Daily-Quota-Remaining": "999"}
        if request.headers.get("authorization") != f"Bearer {API_KEY}":
            return httpx.Response(401, json={"error": {"code": "UNAUTHORIZED"}}, headers=headers)
        ts, nonce = request.headers.get("x-kyuu-timestamp", ""), request.headers.get("x-kyuu-nonce", "")
        canonical = f"POST\n{request.url.path}\n{ts}\n{nonce}\n{hashlib.sha256(request.content).hexdigest()}"
        expected = "v1=" + hmac.new(SIGNING_SECRET.encode(), canonical.encode(), hashlib.sha256).hexdigest()
        if request.headers.get("x-kyuu-signature") != expected:
            return httpx.Response(401, json={"error": {"code": "INVALID_SIGNATURE"}}, headers=headers)
        if self.force is not None:
            status, code, extra = self.force
            return httpx.Response(status, json={"error": {"code": code}}, headers={**headers, **extra})
        body = json.loads(request.content)
        self.bodies.append(body)
        assert set(body) <= {"ticketCode", "eventId", "fields"}, body
        code = body["ticketCode"]
        if code.startswith("KYC26-OK-"):
            data = {
                "valid": True,
                "ticketStatus": "PAID",
                "holderAssigned": True,
                "holder": {"name": f"Holder {code[-4:]}", "pairwiseId": f"kh_{code[-4:].lower()}"},
                "event": {"id": "kyuucon-presale-day1", "title": "PRE SALE Day 1 Pass"},
                "checkIn": {"scanned": False},
            }
        elif code.startswith("KYC26-DAY3-"):
            data = {
                "valid": True,
                "ticketStatus": "PAID",
                "holderAssigned": False,
                "event": {"id": "kyuucon-onsite-day3", "title": "ON SITE Day 3 Pass"},
            }
        elif code.startswith("KYC26-UNPAID-"):
            data = {"valid": False, "ticketStatus": "UNPAID", "event": {"id": "kyuucon-presale-day1"}}
        else:
            return httpx.Response(404, json={"error": {"code": "TICKET_NOT_FOUND"}}, headers=headers)
        return httpx.Response(200, json={"data": data}, headers=headers)


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase12TicketingDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import httpx
        import psycopg
        from psycopg.rows import dict_row

        from app.services.ticketing import http as ticketing_http
        from app.services.ticketing import service as service_mod

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))

        cls._env = mock.patch.dict(os.environ, {"TICKETING_MASTER_KEY": MASTER_KEY})
        cls._env.start()
        cls.upstream = FakeKyuucon()
        ticketing_http.set_transport_override(httpx.MockTransport(cls.upstream))
        service_mod.set_connection_factory(lambda: psycopg.connect(TEST_DB_URL, row_factory=dict_row))
        cls._old_resolver = service_mod.verification_service.resolver
        service_mod.verification_service.resolver = public_resolver

    @classmethod
    def tearDownClass(cls) -> None:
        from app.services.ticketing import http as ticketing_http
        from app.services.ticketing import service as service_mod

        ticketing_http.set_transport_override(None)
        service_mod.set_connection_factory(None)
        service_mod.verification_service.resolver = cls._old_resolver
        cls._env.stop()

    def setUp(self) -> None:
        from app import live_events
        from app.sales import checkout

        patcher = mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0))
        patcher.start()
        self.addCleanup(patcher.stop)
        publish = mock.patch.object(live_events.hub, "publish")
        publish.start()
        self.addCleanup(publish.stop)
        self.upstream.force = None
        self.save_config()
        # Verification alone no longer closes an open event.
        self.run_sql("UPDATE public.events SET check_in_mode = 'ticket_required' WHERE id = %s", (ACTIVE_EVENT,))

    # ------------------------------------------------------------------ helpers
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

    def run_sql(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(sql, params or None)

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
        with self.request_conn() as conn:
            return conn.execute(sql, params).fetchone()

    def query_all(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        with self.request_conn() as conn:
            return conn.execute(sql, params).fetchall()

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def assert_http(self, status: int, fn, *args: Any, **kwargs: Any) -> str:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status, ctx.exception.detail)
        return str(ctx.exception.detail)

    def save_config(self, **overrides: Any):
        from app.events.routes.ticketing import put_ticketing_config
        from app.schemas import TicketingConfigIn

        body: dict[str, Any] = {
            "enabled": True,
            "provider_type": "kyuucon_2026",
            "endpoint_url": "",
            "api_key": API_KEY,
            "hmac_enabled": True,
            "signing_secret": SIGNING_SECRET,
            "accepted_event_ids": ACCEPTED,
            "timeout_ms": 1000,
            "failure_policy": "strict",
        }
        body.update(overrides)
        with self.request_conn() as conn:
            out = put_ticketing_config(ACTIVE_EVENT, TicketingConfigIn.model_validate(body), self.load_user(ORGANIZER_ID), conn)
        self.run_sql("UPDATE public.event_ticketing_configs SET locked_until = NULL WHERE event_id = %s", (ACTIVE_EVENT,))
        return out

    def new_user(self) -> str:
        user_id = str(uuid.uuid4())
        suffix = uuid.uuid4().hex[:8]
        self.run_sql(
            "INSERT INTO public.users (id, email, username, password_hash, email_verified_at) VALUES (%s, %s, %s, 'DEMO_HASH_test', NOW())",
            (user_id, f"p12-{suffix}@test.local", f"Ticket{suffix}"),
        )
        self.run_sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')", (user_id,)
        )
        return user_id

    def check_in(self, user_id: str, code: str):
        from app.events.routes.check_in import check_in_event
        from app.schemas import CheckInRequest

        with self.request_conn() as conn:
            return check_in_event(ACTIVE_EVENT, CheckInRequest(uid_code=code), fake_request(), self.load_user(user_id), conn)

    def verified_visitor(self) -> dict[str, Any]:
        user_id = self.new_user()
        code = f"KYC26-OK-{uuid.uuid4().hex[:6].upper()}"
        res = self.check_in(user_id, code)
        return {"user_id": user_id, "id": res.participant.id, "qr": res.participant.qr_code, "code": code}

    def lookup(self, code: str, user_id: str = MERCHANT_ID):
        from app.events.routes.ticketing import lookup_participant_for_pos

        with self.request_conn() as conn:
            return lookup_participant_for_pos(ACTIVE_EVENT, code=code, current_user=self.load_user(user_id), conn=conn)

    def checkout(self, qr: str | None = None):
        from app.sales.routes.pos import pos_checkout
        from app.schemas import PosCheckoutRequest

        body: dict[str, Any] = {
            "client_tx_id": f"p12-{uuid.uuid4()}",
            "event_id": ACTIVE_EVENT,
            "tenant_event_id": BOOTH_A01,
            "actual_amount_idr": 75_000,
            "items": [{"tenant_item_id": ITEM_SHIKISHI, "item_name": "Shikishi", "unit_price_idr": 75_000, "quantity": 1}],
        }
        if qr:
            body["buyer_qr_code"] = qr
        with self.request_conn() as conn:
            return pos_checkout(PosCheckoutRequest.model_validate(body), self.load_user(MERCHANT_ID), conn, idempotency_key=None)

    def claim(self, token: str, user_id: str):
        from app.sales.routes.orders import claim_order
        from app.schemas import ClaimOrderRequest

        with self.request_conn() as conn:
            return claim_order(ClaimOrderRequest(claim_token=token), self.load_user(user_id), conn)

    def tx_by_token(self, token: str) -> dict[str, Any] | None:
        return self.query_one("SELECT * FROM public.transactions WHERE claim_token = %s", (token,))

    # ================================================================ admin
    def test_admin_config_never_returns_or_stores_plaintext_secrets(self) -> None:
        from app.events.routes.ticketing import get_ticketing_config

        with self.request_conn() as conn:
            out = get_ticketing_config(ACTIVE_EVENT, self.load_user(ORGANIZER_ID), conn)
        self.assertTrue(out.has_api_key and out.has_signing_secret and out.enabled)
        self.assertEqual(out.api_key_hint, f"••••{API_KEY[-4:]}")
        self.assertEqual(out.endpoint_url, "https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup")
        dumped = out.model_dump_json()
        self.assertNotIn(API_KEY, dumped)
        self.assertNotIn(SIGNING_SECRET, dumped)
        row = self.query_one("SELECT * FROM public.event_ticketing_configs WHERE event_id = %s", (ACTIVE_EVENT,))
        self.assertNotIn(API_KEY, json.dumps(row, default=str))
        self.assertNotIn(SIGNING_SECRET, json.dumps(row, default=str))

        # Omitting the secrets on a later save keeps them.
        kept = self.save_config(api_key=None, signing_secret=None, timeout_ms=2000)
        self.assertTrue(kept.has_api_key and kept.has_signing_secret)
        self.assertEqual(kept.timeout_ms, 2000)

    def test_admin_put_rejects_unsafe_endpoint_and_incomplete_config(self) -> None:
        for url in ["https://127.0.0.1/lookup", "http://kyuucon-api.jagadsaga.group/v1/x", "https://169.254.169.254/x"]:
            with self.subTest(url=url):
                self.assert_http(422, self.save_config, endpoint_url=url)
        self.assert_http(422, self.save_config, hmac_enabled=True, signing_secret=None, clear_signing_secret=True)
        self.assert_http(422, self.save_config, secret_env_key="JWT_SECRET")

    def test_admin_test_lookup_and_masked_logs(self) -> None:
        from app.events.routes.ticketing import get_ticketing_logs, test_ticketing_config
        from app.schemas import TicketingTestRequest

        organizer = self.load_user(ORGANIZER_ID)
        with self.request_conn() as conn:
            res = test_ticketing_config(ACTIVE_EVENT, TicketingTestRequest(ticket_code="kyc26-ok-test1"), organizer, conn)
        self.assertTrue(res.valid)
        self.assertEqual(res.holder_name, "Holder EST1")
        self.assertEqual(res.ticket_tier, "PRE SALE Day 1 Pass")
        self.assertEqual(res.http_status, 200)
        self.assertTrue(res.upstream_request_id and res.upstream_request_id.startswith("req_"))
        self.assertEqual((res.rate_limit_remaining, res.daily_quota_remaining), (50, 999))
        self.assertEqual(res.ticket_code_masked, "***-EST1")

        # Draft config: Mock provider, nothing saved.
        with self.request_conn() as conn:
            draft = test_ticketing_config(
                ACTIVE_EVENT,
                TicketingTestRequest.model_validate(
                    {"ticket_code": "KYC26-UNPAID-0003", "config": {"provider_type": "mock", "accepted_event_ids": ACCEPTED}}
                ),
                organizer,
                conn,
            )
        self.assertEqual((draft.status, draft.tested_saved_config), ("UNPAID", False))

        with self.request_conn() as conn:
            logs = get_ticketing_logs(ACTIVE_EVENT, organizer, conn).logs
        self.assertGreaterEqual(len(logs), 2)
        self.assertLessEqual(len(logs), 20)
        self.assertEqual(logs[0].trigger_source, "admin_test")
        every_log = self.query_all("SELECT * FROM public.ticket_verification_logs")
        blob = json.dumps(every_log, default=str).upper()
        self.assertNotIn("KYC26-OK-TEST1", blob)
        self.assertNotIn("KYC26-UNPAID-0003", blob)
        self.assertNotIn(API_KEY.upper(), blob)

    # ============================================================== check-in
    def test_external_ticket_check_in_creates_verified_pass(self) -> None:
        user_id = self.new_user()
        res = self.check_in(user_id, "kyc26-ok-a1b2c3")
        self.assertEqual(res.role_type, "buyer")
        self.assertTrue(res.is_new_join)
        self.assertIsNotNone(res.ticket_verification)
        self.assertTrue(res.ticket_verification.allowed)
        self.assertEqual(res.participant.holder_name, "Holder B2C3")
        self.assertEqual(res.participant.external_ticket_masked, "***-B2C3")
        row = self.query_one("SELECT * FROM public.event_participants WHERE id = %s", (res.participant.id,))
        self.assertEqual(row["external_ticket_code"], "KYC26-OK-A1B2C3")
        self.assertIsNotNone(row["last_verified_at"])
        self.assertEqual(self.upstream.bodies[-1], {"ticketCode": "KYC26-OK-A1B2C3"})  # multi-pass: no eventId

        # The same ticket cannot admit a second attendee; no upstream call spent.
        calls = self.upstream.calls
        self.assert_http(409, self.check_in, self.new_user(), "KYC26-OK-A1B2C3")
        self.assertEqual(self.upstream.calls, calls)

    def test_new_kyuucon_event_with_zero_local_codes_starts_and_checks_in(self) -> None:
        """An event created with KYUUCON verification and NO RallyPOS Event
        Ticket Codes starts cleanly and admits a visitor holding a paid
        KYUUCON ticket (the organizer card only prompts for Booth codes)."""
        from app.events.routes.organizer import create_event, update_event_status
        from app.events.routes.check_in import check_in_event
        from app.schemas import CheckInRequest, CreateEventRequest, UpdateEventStatusRequest

        organizer = self.load_user(ORGANIZER_ID)
        payload = CreateEventRequest.model_validate(
            {
                "name": f"P15 KYUUCON Zero Codes {uuid.uuid4().hex[:6]}",
                "min_stamp_spend_idr": 20000,
                "admin_void_pin": "1234",
                "ticketing_verification": {
                    "enabled": True,
                    "provider_type": "kyuucon_2026",
                    "endpoint_url": "",
                    "api_key": API_KEY,
                    "hmac_enabled": True,
                    "signing_secret": SIGNING_SECRET,
                    "accepted_event_ids": ACCEPTED,
                    "timeout_ms": 1000,
                    "failure_policy": "strict",
                },
            }
        )
        with self.request_conn() as conn:
            event = create_event(payload, organizer, conn).event
        self.assertEqual(event.ticketing_provider_type, "kyuucon_2026")
        count = self.query_one("SELECT COUNT(*) AS n FROM public.ticket_uids WHERE event_id = %s", (event.id,))
        self.assertEqual(count["n"], 0)

        with self.request_conn() as conn:
            started = update_event_status(event.id, UpdateEventStatusRequest(status="active"), organizer, conn)
        self.assertEqual(started.event.status, "active")

        user_id = self.new_user()
        with self.request_conn() as conn:
            res = check_in_event(
                event.id, CheckInRequest(uid_code="KYC26-OK-Z0C0DE"), fake_request(), self.load_user(user_id), conn
            )
        self.assertEqual(res.role_type, "buyer")
        self.assertIsNone(res.ticket_uid)
        self.assertTrue(res.ticket_verification.allowed)
        self.assertEqual(res.participant.holder_name, "Holder C0DE")
        row = self.query_one(
            "SELECT external_ticket_code FROM public.event_participants WHERE event_id = %s AND user_id = %s",
            (event.id, user_id),
        )
        self.assertEqual(row["external_ticket_code"], "KYC26-OK-Z0C0DE")
        # Still no local codes: nothing was minted to make the check-in work.
        count = self.query_one("SELECT COUNT(*) AS n FROM public.ticket_uids WHERE event_id = %s", (event.id,))
        self.assertEqual(count["n"], 0)

    def test_check_in_with_rejected_ticket_creates_nothing(self) -> None:
        for code, expected in [("KYC26-UNPAID-0001", "not been paid"), ("KYC26-DAY3-0001", "not valid for this event day")]:
            with self.subTest(code=code):
                user_id = self.new_user()
                detail = self.assert_http(403, self.check_in, user_id, code)
                self.assertIn(expected, detail)
                self.assertIsNone(
                    self.query_one(
                        "SELECT 1 FROM public.event_participants WHERE event_id = %s AND user_id = %s",
                        (ACTIVE_EVENT, user_id),
                    )
                )
        # A code that is neither an Event Ticket Code nor known upstream.
        self.assertIn("does not recognize", self.assert_http(403, self.check_in, self.new_user(), "TKT-DOES-NOT-EXIST"))

    # =================================================================== POS
    def test_pos_pass_scan_shows_verified_holder(self) -> None:
        visitor = self.verified_visitor()
        calls = self.upstream.calls
        res = self.lookup(visitor["qr"].lower())
        self.assertEqual(self.upstream.calls, calls + 1)  # fresh lookup on every scan
        tv = res.ticket_verification
        self.assertIsNotNone(tv)
        self.assertTrue(tv.allowed and tv.valid)
        self.assertEqual(tv.holder_name, f"Holder {visitor['code'][-4:]}")
        self.assertEqual(tv.ticket_tier, "PRE SALE Day 1 Pass")
        self.lookup(visitor["qr"])
        self.assertEqual(self.upstream.calls, calls + 2)  # no caching across scans
        log = self.query_one(
            "SELECT * FROM public.ticket_verification_logs WHERE participant_id = %s ORDER BY created_at DESC LIMIT 1",
            (visitor["id"],),
        )
        self.assertEqual((log["trigger_source"], log["result_status"], log["allowed"]), ("pos_pass_scan", "VALID", True))

    def test_pos_pass_scan_blocks_rejected_or_unlinked_pass(self) -> None:
        visitor = self.verified_visitor()
        self.run_sql(
            "UPDATE public.event_participants SET external_ticket_code = 'KYC26-UNPAID-0042' WHERE id = %s",
            (visitor["id"],),
        )
        tv = self.lookup(visitor["qr"]).ticket_verification
        self.assertFalse(tv.allowed)
        self.assertEqual(tv.status, "UNPAID")
        self.assertTrue((tv.message or "").startswith("Ticket not verified"))

        self.run_sql("UPDATE public.event_participants SET external_ticket_code = NULL WHERE id = %s", (visitor["id"],))
        calls = self.upstream.calls
        tv = self.lookup(visitor["qr"]).ticket_verification
        self.assertFalse(tv.allowed)
        self.assertIn("no event ticket linked", tv.message or "")
        self.assertEqual(self.upstream.calls, calls)

    def test_pos_lookup_requires_a_booth_at_the_event(self) -> None:
        visitor = self.verified_visitor()
        self.assert_http(403, self.lookup, visitor["qr"], user_id=visitor["user_id"])
        self.assert_http(404, self.lookup, "EV-ZZZZZZ")

    def test_checkout_trusts_recent_scan_then_rechecks(self) -> None:
        visitor = self.verified_visitor()
        self.lookup(visitor["qr"])
        calls = self.upstream.calls
        res = self.checkout(visitor["qr"])
        self.assertEqual(res.participant.id, visitor["id"])
        self.assertEqual(self.upstream.calls, calls)  # covered by the scan a moment ago

        self.run_sql(
            "UPDATE public.ticket_verification_logs SET created_at = NOW() - INTERVAL '1 hour' WHERE participant_id = %s",
            (visitor["id"],),
        )
        self.checkout(visitor["qr"])
        self.assertEqual(self.upstream.calls, calls + 1)  # stale scan: fresh lookup

        self.run_sql(
            "UPDATE public.event_participants SET external_ticket_code = 'KYC26-UNPAID-0077' WHERE id = %s",
            (visitor["id"],),
        )
        self.run_sql("DELETE FROM public.ticket_verification_logs WHERE participant_id = %s", (visitor["id"],))
        before = self.query_one("SELECT COUNT(*) AS n FROM public.transactions WHERE participant_id = %s", (visitor["id"],))
        self.assert_http(403, self.checkout, visitor["qr"])
        after = self.query_one("SELECT COUNT(*) AS n FROM public.transactions WHERE participant_id = %s", (visitor["id"],))
        self.assertEqual(before["n"], after["n"])
        self.checkout(None)  # walk-up sales are never blocked

    # ================================================================= claims
    def test_claim_keeps_token_when_upstream_is_down_then_succeeds(self) -> None:
        visitor = self.verified_visitor()
        sale = self.checkout(None)
        token = sale.claim_token
        self.upstream.force = (503, "SERVICE_UNAVAILABLE", {})
        calls = self.upstream.calls
        self.assert_http(503, self.claim, token, visitor["user_id"])
        self.assertEqual(self.upstream.calls, calls + 2)  # one bounded retry
        tx = self.tx_by_token(token)
        self.assertIsNotNone(tx, "claim token must not be consumed")
        self.assertIsNone(tx["participant_id"])

        self.upstream.force = None
        res = self.claim(token, visitor["user_id"])
        self.assertTrue(res.newly_claimed)
        self.assertTrue(res.ticket_verification and res.ticket_verification.allowed)
        log = self.query_one(
            "SELECT * FROM public.ticket_verification_logs WHERE participant_id = %s ORDER BY created_at DESC LIMIT 1",
            (visitor["id"],),
        )
        self.assertEqual(log["trigger_source"], "claim_receipt_qr")

    def test_claim_with_rejected_ticket_is_403_and_token_survives(self) -> None:
        visitor = self.verified_visitor()
        self.run_sql(
            "UPDATE public.event_participants SET external_ticket_code = 'KYC26-UNPAID-0099' WHERE id = %s",
            (visitor["id"],),
        )
        token = self.checkout(None).claim_token
        detail = self.assert_http(403, self.claim, token, visitor["user_id"])
        self.assertIn("not been paid", detail)
        self.assertIsNone(self.tx_by_token(token)["participant_id"])

        self.run_sql("UPDATE public.event_participants SET external_ticket_code = NULL WHERE id = %s", (visitor["id"],))
        self.assertIn("no event ticket linked", self.assert_http(403, self.claim, token, visitor["user_id"]))

    def test_429_lock_is_persisted_and_short_circuits(self) -> None:
        visitor = self.verified_visitor()
        self.upstream.force = (429, "CLIENT_TEMP_LOCKED", {"Retry-After": "120"})
        calls = self.upstream.calls
        tv = self.lookup(visitor["qr"]).ticket_verification
        self.assertEqual((tv.status, tv.allowed), ("TEMP_LOCKED", False))
        self.assertEqual(self.upstream.calls, calls + 1)  # 429 is never retried
        row = self.query_one("SELECT locked_until FROM public.event_ticketing_configs WHERE event_id = %s", (ACTIVE_EVENT,))
        remaining = (row["locked_until"] - datetime.now(timezone.utc)).total_seconds()
        self.assertTrue(100 < remaining <= 121, remaining)

        self.upstream.force = None
        token = self.checkout(None).claim_token
        self.assert_http(503, self.claim, token, visitor["user_id"])
        self.assertEqual(self.upstream.calls, calls + 1)  # locked: nothing sent
        self.assertIsNone(self.tx_by_token(token)["participant_id"])

    def test_fail_open_policy_lets_previously_verified_pass_through(self) -> None:
        self.save_config(failure_policy="fail_open_if_checked_in")
        visitor = self.verified_visitor()
        token = self.checkout(None).claim_token
        self.upstream.force = (503, "SERVICE_UNAVAILABLE", {})
        res = self.claim(token, visitor["user_id"])
        self.assertTrue(res.newly_claimed)
        self.assertIn("verified before", res.ticket_verification.warning_message or "")

    def test_disabled_verification_changes_nothing(self) -> None:
        self.save_config(enabled=False)
        user_id = self.new_user()
        self.run_sql(
            "INSERT INTO public.event_participants (id, event_id, user_id, qr_code) VALUES (%s, %s, %s, %s)",
            (str(uuid.uuid4()), ACTIVE_EVENT, user_id, "EV-" + uuid.uuid4().hex[:6].upper()),
        )
        calls = self.upstream.calls
        token = self.checkout(None).claim_token
        self.assertTrue(self.claim(token, user_id).newly_claimed)
        self.assertEqual(self.upstream.calls, calls)

    def test_migration_009_is_idempotent(self) -> None:
        sql = MIGRATION_009.read_text(encoding="utf-8")
        self.run_sql(sql)
        self.run_sql(sql)
        row = self.query_one(
            "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name = 'event_participants' "
            "AND column_name IN ('external_ticket_code','holder_pairwise_id','holder_name','ticket_tier','last_verified_at')"
        )
        self.assertEqual(row["n"], 5)


if __name__ == "__main__":
    unittest.main()

