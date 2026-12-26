"""Phase 10 walk-up checkout + claim receipts against a real PostgreSQL database.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
import threading
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from unittest import mock

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_006 = SQL_DIR / "migrations" / "006_phase10_tier1_qris_claim.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # owns booth A-01 (Kitsune)
OTHER_MERCHANT_ID = "20000000-0000-4000-8000-000000000102"  # owns booth A-04
BOOTH_A01 = "30000000-0000-4000-8000-000000000101"
KITSUNE_BRAND = "31000000-0000-4000-8000-000000000001"
ITEM_SHIKISHI = "50000000-0000-4000-8000-000000000001"  # 75,000
DEMO_STATIC = (
    "00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI"
    "51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID"
    "5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D"
)


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase10WalkUpDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))

    def setUp(self) -> None:
        from app import live_events
        from app.sales import checkout

        patcher = mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.published: list[tuple[str, str, dict[str, Any]]] = []
        publish_patcher = mock.patch.object(
            live_events.hub,
            "publish",
            side_effect=lambda event_id, event_type, data=None: self.published.append(
                (str(event_id), event_type, dict(data or {}))
            ),
        )
        publish_patcher.start()
        self.addCleanup(publish_patcher.stop)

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

    def count(self, sql: str, params: tuple[Any, ...] = ()) -> int:
        row = self.query_one(sql, params)
        assert row is not None
        return int(next(iter(row.values())))

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def new_user(self, *, checked_in: bool = True) -> dict[str, Any]:
        user_id = str(uuid.uuid4())
        suffix = uuid.uuid4().hex[:8]
        self.run_sql(
            "INSERT INTO public.users (id, email, username, password_hash, email_verified_at) VALUES (%s, %s, %s, 'DEMO_HASH_test', NOW())",
            (user_id, f"walkup-{suffix}@test.local", f"Walker{suffix}"),
        )
        self.run_sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')",
            (user_id,),
        )
        visitor: dict[str, Any] = {"user_id": user_id, "username": f"Walker{suffix}", "id": None, "qr": None}
        if checked_in:
            visitor["id"] = str(uuid.uuid4())
            visitor["qr"] = "EV-" + uuid.uuid4().hex[:6].upper()
            self.run_sql(
                "INSERT INTO public.event_participants (id, event_id, user_id, qr_code) VALUES (%s, %s, %s, %s)",
                (visitor["id"], ACTIVE_EVENT, user_id, visitor["qr"]),
            )
        return visitor

    def payload(self, *, qr: str | None = None, unit_price: int | None = None, **overrides: Any):
        from app.schemas import PosCheckoutRequest

        items = (
            [{"tenant_item_id": None, "item_name": "Small print", "unit_price_idr": unit_price, "quantity": 1}]
            if unit_price is not None
            else [{"tenant_item_id": ITEM_SHIKISHI, "item_name": "Shikishi", "unit_price_idr": 75_000, "quantity": 1}]
        )
        body: dict[str, Any] = {
            "client_tx_id": f"test-{uuid.uuid4()}",
            "event_id": ACTIVE_EVENT,
            "tenant_event_id": BOOTH_A01,
            "actual_amount_idr": unit_price or 75_000,
            "items": items,
        }
        if qr is not None:
            body["buyer_qr_code"] = qr
        body.update(overrides)
        return PosCheckoutRequest.model_validate(body)

    def checkout(self, payload, *, user_id: str = MERCHANT_ID, key: str | None = None):
        from app.sales.routes.pos import pos_checkout

        with self.request_conn() as conn:
            return pos_checkout(payload, self.load_user(user_id), conn, idempotency_key=key)

    def walk_up(self, **kwargs: Any):
        return self.checkout(self.payload(**kwargs))

    def claim(self, token: str, user_id: str):
        from app.sales.routes.orders import claim_order
        from app.schemas import ClaimOrderRequest

        with self.request_conn() as conn:
            return claim_order(ClaimOrderRequest(claim_token=token), self.load_user(user_id), conn)

    def revoke(self, order_id: str, *, user_id: str = MERCHANT_ID):
        from app.sales.routes.orders import revoke_claim

        with self.request_conn() as conn:
            return revoke_claim(order_id, self.load_user(user_id), conn)

    def reverse(self, transaction_id: str, *, user_id: str = ORGANIZER_ID, pin: str | None = None):
        from app.sales.routes.pos import pos_reverse
        from app.schemas import PosReverseRequest

        with self.request_conn() as conn:
            return pos_reverse(
                PosReverseRequest(transaction_id=transaction_id, admin_void_pin=pin),
                self.load_user(user_id),
                conn,
            )

    def expire(self, tx_id: str) -> None:
        self.run_sql(
            "UPDATE public.transactions SET claim_expires_at = NOW() - INTERVAL '1 second' WHERE id = %s",
            (tx_id,),
        )

    def booth_stamps(self, participant_id: str) -> int:
        return self.count(
            "SELECT COUNT(*) FROM public.stamps WHERE participant_id = %s AND tenant_event_id = %s AND stamp_type = 'booth'",
            (participant_id, BOOTH_A01),
        )

    def participant(self, participant_id: str) -> dict[str, Any]:
        row = self.query_one("SELECT * FROM public.event_participants WHERE id = %s", (participant_id,))
        assert row is not None
        return row

    def booth(self) -> dict[str, Any]:
        row = self.query_one("SELECT * FROM public.tenant_events WHERE id = %s", (BOOTH_A01,))
        assert row is not None
        return row

    def assert_http(self, status: int, fn, *args: Any, **kwargs: Any) -> str:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status, ctx.exception.detail)
        return str(ctx.exception.detail)

    # ================================================== 1. walk-up creation
    def test_walk_up_checkout_creates_unclaimed_order_with_token(self) -> None:
        booth_before = self.booth()
        res = self.walk_up()
        self.assertIsNone(res.participant)
        self.assertIsNone(res.unlocked_stamp)
        self.assertIsNotNone(res.claim_token)
        self.assertEqual(len(res.claim_token), 32)
        self.assertIsNotNone(res.claim_expires_at)
        self.assertIsNone(res.transaction.participant_id)

        row = self.query_one("SELECT * FROM public.transactions WHERE id = %s", (res.transaction.id,))
        self.assertIsNone(row["participant_id"])
        self.assertEqual(row["claim_token"], res.claim_token)
        self.assertIsNone(row["claimed_at"])
        ttl = (row["claim_expires_at"] - row["created_at"]).total_seconds()
        self.assertAlmostEqual(ttl, 15 * 60, delta=1)
        # Server-side pricing still applies; booth books the revenue now.
        self.assertEqual(row["actual_amount_idr"], 75_000)
        self.assertEqual(row["leaderboard_amount_idr"], 75_000)
        booth_after = self.booth()
        self.assertEqual(booth_after["event_sales_idr"], booth_before["event_sales_idr"] + 75_000)
        self.assertEqual(booth_after["unique_stamps_count"], booth_before["unique_stamps_count"])
        self.assertIn("order.created", [p[1] for p in self.published])
        # The secret never rides in the order or the broadcast.
        self.assertNotIn("claim_token", res.transaction.model_dump())
        self.assertNotIn(res.claim_token, json.dumps([p[2] for p in self.published]))

    def test_walk_up_idempotency_replay_returns_same_token(self) -> None:
        from fastapi.responses import JSONResponse

        payload = self.payload()
        key = str(uuid.uuid4())
        first = self.checkout(payload, key=key)
        replay = self.checkout(payload, key=key)
        self.assertIsInstance(replay, JSONResponse)
        body = json.loads(replay.body)
        self.assertEqual(body["transaction"]["id"], first.transaction.id)
        self.assertEqual(body["claim_token"], first.claim_token)
        self.assertEqual(
            self.count("SELECT COUNT(*) FROM public.transactions WHERE client_tx_id = %s", (payload.client_tx_id,)),
            1,
        )
        # client_tx_id replay (offline queue) also returns the live token.
        again = self.checkout(payload)
        self.assertEqual(again.claim_token, first.claim_token)

    # ========================================================= 2. claiming
    def test_claim_binds_visitor_and_awards_stamp_once(self) -> None:
        visitor = self.new_user()
        sale = self.walk_up()
        res = self.claim(sale.claim_token, visitor["user_id"])
        self.assertTrue(res.newly_claimed)
        self.assertEqual(res.transaction.participant_id, visitor["id"])
        self.assertIsNotNone(res.transaction.claimed_at)
        self.assertIsNotNone(res.unlocked_stamp)
        self.assertEqual(res.booth_number, "A-01")
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        p = self.participant(visitor["id"])
        self.assertEqual(p["actual_spent_idr"], 75_000)
        self.assertGreaterEqual(p["leaderboard_idr"], 75_000)

        claimed = [d for _, t, d in self.published if t == "order.claimed"]
        self.assertEqual(len(claimed), 1)
        self.assertEqual(claimed[0]["order_id"], sale.transaction.id)
        self.assertEqual(claimed[0]["booth_id"], BOOTH_A01)
        self.assertEqual(claimed[0]["visitor_username"], visitor["username"])
        self.assertIsNotNone(claimed[0]["claimed_at"])

        # Same visitor re-opening the link: receipt again, nothing credited twice.
        again = self.claim(sale.claim_token, visitor["user_id"])
        self.assertFalse(again.newly_claimed)
        self.assertEqual(self.participant(visitor["id"])["actual_spent_idr"], 75_000)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)

    def test_second_walk_up_claim_does_not_double_stamp(self) -> None:
        visitor = self.new_user()
        before = self.booth()["unique_stamps_count"]
        first = self.claim(self.walk_up().claim_token, visitor["user_id"])
        second = self.claim(self.walk_up().claim_token, visitor["user_id"])
        self.assertIsNotNone(first.unlocked_stamp)
        self.assertIsNone(second.unlocked_stamp)
        self.assertTrue(second.already_had_stamp)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        self.assertEqual(self.booth()["unique_stamps_count"], before + 1)

    def test_claim_below_stamp_minimum_credits_without_stamp(self) -> None:
        visitor = self.new_user()
        res = self.claim(self.walk_up(unit_price=5_000).claim_token, visitor["user_id"])
        self.assertIsNone(res.unlocked_stamp)
        self.assertEqual(self.booth_stamps(visitor["id"]), 0)
        self.assertEqual(self.participant(visitor["id"])["actual_spent_idr"], 5_000)

    def test_double_claim_by_another_visitor_is_409(self) -> None:
        a, b = self.new_user(), self.new_user()
        sale = self.walk_up()
        self.claim(sale.claim_token, a["user_id"])
        detail = self.assert_http(409, self.claim, sale.claim_token, b["user_id"])
        self.assertIn("already claimed", detail)
        self.assertEqual(self.participant(b["id"])["actual_spent_idr"], 0)

    def test_concurrent_claims_bind_exactly_one_visitor(self) -> None:
        from fastapi import HTTPException

        sale = self.walk_up()
        visitors = [self.new_user() for _ in range(4)]
        outcomes: list[Any] = []
        barrier = threading.Barrier(len(visitors))

        def worker(v: dict[str, Any]) -> None:
            barrier.wait()
            try:
                outcomes.append(self.claim(sale.claim_token, v["user_id"]))
            except HTTPException as exc:
                outcomes.append(exc.status_code)

        threads = [threading.Thread(target=worker, args=(v,)) for v in visitors]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
        winners = [o for o in outcomes if not isinstance(o, int)]
        self.assertEqual(len(winners), 1)
        self.assertEqual(sorted(o for o in outcomes if isinstance(o, int)), [409, 409, 409])
        self.assertEqual(len([1 for _, t, _ in self.published if t == "order.claimed"]), 1)

    def test_unknown_expired_and_voided_tokens(self) -> None:
        visitor = self.new_user()
        self.assertIn("not valid", self.assert_http(404, self.claim, "nope-" + uuid.uuid4().hex, visitor["user_id"]))

        expired = self.walk_up()
        self.expire(expired.transaction.id)
        self.assertIn("expired", self.assert_http(410, self.claim, expired.claim_token, visitor["user_id"]))

        voided = self.walk_up()
        res = self.reverse(voided.transaction.id)
        self.assertIsNone(res.participant)
        self.assertIn("voided", self.assert_http(410, self.claim, voided.claim_token, visitor["user_id"]))
        self.assertEqual(self.participant(visitor["id"])["actual_spent_idr"], 0)
        self.assertEqual(
            self.count("SELECT COUNT(*) FROM public.transactions WHERE participant_id = %s", (visitor["id"],)), 0
        )

    def test_claim_without_event_pass_requires_check_in_and_keeps_token(self) -> None:
        self.run_sql("UPDATE public.events SET check_in_mode = 'ticket_required' WHERE id = %s", (ACTIVE_EVENT,))
        self.addCleanup(
            self.run_sql, "UPDATE public.events SET check_in_mode = 'open' WHERE id = %s", (ACTIVE_EVENT,)
        )
        stranger = self.new_user(checked_in=False)
        sale = self.walk_up()
        detail = self.assert_http(428, self.claim, sale.claim_token, stranger["user_id"])
        self.assertIn("CHECK_IN_REQUIRED", detail)
        row = self.query_one("SELECT participant_id, claimed_at FROM public.transactions WHERE id = %s", (sale.transaction.id,))
        self.assertIsNone(row["participant_id"])
        self.assertIsNone(row["claimed_at"])
        # After checking in (pass created) the same token still works.
        participant_id = str(uuid.uuid4())
        self.run_sql(
            "INSERT INTO public.event_participants (id, event_id, user_id, qr_code) VALUES (%s, %s, %s, %s)",
            (participant_id, ACTIVE_EVENT, stranger["user_id"], "EV-" + uuid.uuid4().hex[:6].upper()),
        )
        self.assertEqual(self.claim(sale.claim_token, stranger["user_id"]).participant.id, participant_id)

    # ======================================================= 3. revoke-claim
    def test_revoke_claim_reverses_credit_and_reissues_token(self) -> None:
        sniper = self.new_user()
        sale = self.walk_up()
        stamps_before = self.booth()["unique_stamps_count"]
        self.claim(sale.claim_token, sniper["user_id"])
        self.assertEqual(self.booth_stamps(sniper["id"]), 1)

        res = self.revoke(sale.transaction.id)
        self.assertIsNotNone(res.reversed_stamp_id)
        self.assertNotEqual(res.claim_token, sale.claim_token)
        self.assertIsNone(res.transaction.participant_id)
        self.assertIsNone(res.transaction.claimed_at)
        self.assertEqual(self.booth_stamps(sniper["id"]), 0)
        self.assertEqual(self.booth()["unique_stamps_count"], stamps_before)
        p = self.participant(sniper["id"])
        self.assertEqual((p["actual_spent_idr"], p["leaderboard_idr"]), (0, 0))
        self.assertIn("order.claim_revoked", [t for _, t, _ in self.published])

        # The old token is dead; the fresh one works for the real buyer.
        buyer = self.new_user()
        self.assert_http(404, self.claim, sale.claim_token, buyer["user_id"])
        self.assertEqual(self.claim(res.claim_token, buyer["user_id"]).participant.id, buyer["id"])

    def test_revoke_keeps_stamp_when_another_qualifying_sale_exists(self) -> None:
        visitor = self.new_user()
        self.checkout(self.payload(qr=visitor["qr"]))  # direct sale already earned the stamp
        sale = self.walk_up()
        self.claim(sale.claim_token, visitor["user_id"])
        res = self.revoke(sale.transaction.id)
        self.assertIsNone(res.reversed_stamp_id)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        self.assertEqual(self.participant(visitor["id"])["actual_spent_idr"], 75_000)

    def test_revoke_permissions_and_non_walk_up_orders(self) -> None:
        sale = self.walk_up()
        self.assert_http(403, self.revoke, sale.transaction.id, user_id=OTHER_MERCHANT_ID)
        self.assertIsNotNone(self.revoke(sale.transaction.id, user_id=ORGANIZER_ID).claim_token)

        visitor = self.new_user()
        direct = self.checkout(self.payload(qr=visitor["qr"]))
        self.assert_http(409, self.revoke, direct.transaction.id)
        self.assert_http(404, self.revoke, str(uuid.uuid4()))
        self.assert_http(404, self.revoke, "not-a-uuid")

        expired = self.walk_up()
        self.expire(expired.transaction.id)
        fresh = self.revoke(expired.transaction.id)  # re-issue an expired, unclaimed QR
        self.claim(fresh.claim_token, visitor["user_id"])

    # ============================================ 4. null-visitor safety
    def test_ledger_and_analytics_include_unclaimed_walk_ups(self) -> None:
        from app.sales.routes.ledger import get_master_ledger
        from app.sales.routes.booths import get_booth_analytics
        from app.events.routes.directory import list_events_bootstrap
        from app.routers.leaderboard import get_event_leaderboard

        sale = self.walk_up()
        total = self.count("SELECT COUNT(*) FROM public.transactions", ())
        with self.request_conn() as conn:
            page = get_master_ledger(self.load_user(ORGANIZER_ID), conn, limit=100)
        self.assertEqual(page.total_count, total)
        entry = next(e for e in page.entries if e.transaction.id == sale.transaction.id)
        self.assertTrue(entry.is_walk_up)
        self.assertEqual((entry.visitor_username, entry.visitor_qr), ("Walk-Up", "Unclaimed"))
        self.assertEqual(entry.booth_number, "A-01")

        with self.request_conn() as conn:
            searched = get_master_ledger(self.load_user(ORGANIZER_ID), conn, q="walk-up", limit=100)
        self.assertIn(sale.transaction.id, [e.transaction.id for e in searched.entries])

        with self.request_conn() as conn:
            analytics = get_booth_analytics(BOOTH_A01, self.load_user(MERCHANT_ID), conn)
        self.assertIn(sale.transaction.id, [t.id for t in analytics.recent_transactions])
        distinct_buyers = self.count(
            "SELECT COUNT(DISTINCT participant_id) FROM public.transactions WHERE tenant_event_id = %s AND status = 'completed'",
            (BOOTH_A01,),
        )
        self.assertEqual(analytics.total_buyers, distinct_buyers)

        with self.request_conn() as conn:
            boot = list_events_bootstrap(self.load_user(MERCHANT_ID), conn, event_id=ACTIVE_EVENT)
        self.assertIn(sale.transaction.id, [t.id for t in boot.transactions])
        visitor = self.new_user()
        with self.request_conn() as conn:
            boot = list_events_bootstrap(self.load_user(visitor["user_id"]), conn, event_id=ACTIVE_EVENT)
        self.assertNotIn(sale.transaction.id, [t.id for t in boot.transactions])

        with self.request_conn() as conn:
            board = get_event_leaderboard(ACTIVE_EVENT, None, conn)
        self.assertTrue(all(e.username for e in board.entries))

    # ========================================================= 5. QRIS setup
    def test_booth_profile_stores_validated_qris_payload(self) -> None:
        from app.sales.routes.booths import update_booth_profile
        from app.schemas import UpdateBoothProfileRequest

        seeded = self.query_one("SELECT qris_payload FROM public.tenants WHERE id = %s", (KITSUNE_BRAND,))
        self.assertEqual(seeded["qris_payload"], DEMO_STATIC)

        def patch(body: dict[str, Any]):
            with self.request_conn() as conn:
                return update_booth_profile(
                    BOOTH_A01, UpdateBoothProfileRequest.model_validate(body), self.load_user(MERCHANT_ID), conn
                )

        self.assertIn("CRC-16", self.assert_http(422, patch, {"qris_payload": DEMO_STATIC[:-4] + "0000"}))
        self.assertIsNone(patch({"qris_payload": ""}).tenant.qris_payload)
        self.assertEqual(patch({"qris_payload": f" {DEMO_STATIC}\n"}).tenant.qris_payload, DEMO_STATIC)
        # Other edits leave it alone.
        self.assertEqual(patch({"description": "Foil art"}).tenant.qris_payload, DEMO_STATIC)

    # ======================================================= 6. migration 006
    def test_migration_006_upgrades_phase9_database_in_place(self) -> None:
        visitor = self.new_user()
        self.checkout(self.payload(qr=visitor["qr"]))
        before = self.count("SELECT COUNT(*) FROM public.transactions WHERE participant_id IS NOT NULL", ())
        self.run_sql("DELETE FROM public.transactions WHERE participant_id IS NULL")
        self.run_sql(
            """
            DROP INDEX public.uq_transactions_claim_token;
            ALTER TABLE public.transactions
                DROP CONSTRAINT chk_transactions_walkup_claimable,
                DROP CONSTRAINT chk_transactions_claimed_has_visitor,
                DROP COLUMN claim_token, DROP COLUMN claim_expires_at, DROP COLUMN claimed_at,
                ALTER COLUMN participant_id SET NOT NULL;
            ALTER TABLE public.tenants DROP CONSTRAINT chk_tenants_qris_payload, DROP COLUMN qris_payload;
            """
        )
        # Pre-006: walk-ups fail cleanly with a setup message, direct sales keep working.
        self.assertIn("006", self.assert_http(503, self.walk_up))
        self.checkout(self.payload(qr=visitor["qr"]))

        migration = MIGRATION_006.read_text(encoding="utf-8")
        self.run_sql(migration)
        self.run_sql(migration)  # idempotent
        self.assertIsNotNone(self.query_one("SELECT to_regclass('public.uq_transactions_claim_token') AS r")["r"])
        self.assertEqual(
            self.query_one("SELECT qris_payload FROM public.tenants WHERE id = %s", (KITSUNE_BRAND,))["qris_payload"],
            DEMO_STATIC,
        )
        self.assertEqual(
            self.count("SELECT COUNT(*) FROM public.transactions WHERE participant_id IS NOT NULL", ()), before + 1
        )
        self.assertIsNotNone(self.walk_up().claim_token)
        # Constraint: a visitor-less sale must carry a claim token.
        from psycopg import errors

        with self.assertRaises(errors.CheckViolation):
            self.run_sql("UPDATE public.transactions SET claim_token = NULL WHERE participant_id IS NULL")


if __name__ == "__main__":
    unittest.main()
