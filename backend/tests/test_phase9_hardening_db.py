"""Phase 9 backend hardening integration tests against a real PostgreSQL database.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import dataclasses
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
MIGRATION_005 = SQL_DIR / "migrations" / "005_phase9_backend_hardening.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ARCHIVED_EVENT = "10000000-0000-4000-8000-000000000001"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # owns booth A-01
BOOTH_A01 = "30000000-0000-4000-8000-000000000101"
BOOTH_A04 = "30000000-0000-4000-8000-000000000102"  # owned by another tenant
ITEM_SHIKISHI = "50000000-0000-4000-8000-000000000001"  # 75,000
ITEM_STICKERS = "50000000-0000-4000-8000-000000000101"  # 25,000
ITEM_FOREIGN = "50000000-0000-4000-8000-000000000201"  # booth A-04's Pixel Keychain


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase9HardeningDbTests(unittest.TestCase):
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

        # No duplicate-scan cooldown, so one visitor can buy repeatedly in a test.
        patcher = mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0))
        patcher.start()
        self.addCleanup(patcher.stop)
        # Record broadcasts instead of hitting the process-wide hub.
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

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def new_visitor(self) -> dict[str, Any]:
        """A fresh visitor pass in the active event (no stamps, no spend)."""
        user_id = str(uuid.uuid4())
        participant_id = str(uuid.uuid4())
        qr = "EV-" + uuid.uuid4().hex[:6].upper().replace("O", "0")
        suffix = uuid.uuid4().hex[:8]
        self.run_sql(
            """
            INSERT INTO public.users (id, email, username, password_hash, email_verified_at)
            VALUES (%s, %s, %s, 'DEMO_HASH_test', NOW())
            """,
            (user_id, f"visitor-{suffix}@test.local", f"Visitor{suffix}"),
        )
        self.run_sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')",
            (user_id,),
        )
        self.run_sql(
            "INSERT INTO public.event_participants (id, event_id, user_id, qr_code) VALUES (%s, %s, %s, %s)",
            (participant_id, ACTIVE_EVENT, user_id, qr),
        )
        return {"id": participant_id, "user_id": user_id, "qr": qr}

    def checkout_payload(self, qr: str, **overrides: Any):
        from app.schemas import PosCheckoutRequest

        body = {
            "client_tx_id": f"test-{uuid.uuid4()}",
            "event_id": ACTIVE_EVENT,
            "tenant_event_id": BOOTH_A01,
            "buyer_qr_code": qr,
            "actual_amount_idr": 75_000,
            "items": [
                {"tenant_item_id": ITEM_SHIKISHI, "item_name": "Shikishi Print", "unit_price_idr": 75_000, "quantity": 1}
            ],
        }
        body.update(overrides)
        return PosCheckoutRequest.model_validate(body)

    def checkout(self, payload, *, user_id: str = MERCHANT_ID, key: str | None = None):
        from app.sales.routes.pos import pos_checkout

        with self.request_conn() as conn:
            return pos_checkout(payload, self.load_user(user_id), conn, idempotency_key=key)

    def reverse(self, transaction_id: str, pin: str | None, *, user_id: str = MERCHANT_ID):
        from app.sales.routes.pos import pos_reverse
        from app.schemas import PosReverseRequest

        with self.request_conn() as conn:
            return pos_reverse(
                PosReverseRequest(transaction_id=transaction_id, admin_void_pin=pin),
                self.load_user(user_id),
                conn,
            )

    def count(self, sql: str, params: tuple[Any, ...]) -> int:
        row = self.query_one(sql, params)
        assert row is not None
        return int(next(iter(row.values())))

    def booth_stamps(self, participant_id: str, booth_id: str = BOOTH_A01) -> int:
        return self.count(
            """
            SELECT COUNT(*) FROM public.stamps
            WHERE participant_id = %s AND tenant_event_id = %s AND stamp_type = 'booth'
            """,
            (participant_id, booth_id),
        )

    def tx_count(self, participant_id: str) -> int:
        return self.count("SELECT COUNT(*) FROM public.transactions WHERE participant_id = %s", (participant_id,))

    # ===================================================== 1. idempotency keys
    def test_idempotency_replay_returns_original_order_without_duplicates(self) -> None:
        from fastapi.responses import JSONResponse

        visitor = self.new_visitor()
        payload = self.checkout_payload(visitor["qr"])
        key = str(uuid.uuid4())

        first = self.checkout(payload, key=key)
        self.assertIsNotNone(first.unlocked_stamp)
        self.assertEqual(self.tx_count(visitor["id"]), 1)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        booth_sales = self.query_one("SELECT event_sales_idr FROM public.tenant_events WHERE id = %s", (BOOTH_A01,))

        replay = self.checkout(payload, key=key)
        self.assertIsInstance(replay, JSONResponse)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.headers["idempotent-replayed"], "true")
        import json

        body = json.loads(replay.body)
        # Exactly the original response, stamp included.
        self.assertEqual(body, first.model_dump(mode="json", by_alias=True))
        self.assertEqual(body["transaction"]["id"], first.transaction.id)
        self.assertIsNotNone(body["unlocked_stamp"])

        self.assertEqual(self.tx_count(visitor["id"]), 1)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        self.assertEqual(
            self.query_one("SELECT event_sales_idr FROM public.tenant_events WHERE id = %s", (BOOTH_A01,)),
            booth_sales,
        )
        participant = self.query_one(
            "SELECT actual_spent_idr FROM public.event_participants WHERE id = %s", (visitor["id"],)
        )
        self.assertEqual(participant["actual_spent_idr"], 75_000)
        # Only the original request broadcast.
        self.assertEqual([p[1] for p in self.published].count("order.created"), 1)

    def test_idempotency_key_with_different_payload_is_409(self) -> None:
        from fastapi import HTTPException

        visitor = self.new_visitor()
        key = str(uuid.uuid4())
        payload = self.checkout_payload(visitor["qr"])
        self.checkout(payload, key=key)

        tampered = self.checkout_payload(
            visitor["qr"],
            client_tx_id=payload.client_tx_id,
            items=[{"tenant_item_id": ITEM_STICKERS, "item_name": "Holo", "unit_price_idr": 25_000, "quantity": 2}],
            actual_amount_idr=50_000,
        )
        with self.assertRaises(HTTPException) as ctx:
            self.checkout(tampered, key=key)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("already used for a different checkout", ctx.exception.detail)
        self.assertEqual(self.tx_count(visitor["id"]), 1)

    def test_idempotency_keys_are_scoped_per_user(self) -> None:
        visitor = self.new_visitor()
        key = str(uuid.uuid4())
        self.checkout(self.checkout_payload(visitor["qr"]), key=key)
        # Same key from a different user is a different key: the organizer's sale goes through.
        second = self.checkout(self.checkout_payload(visitor["qr"]), user_id=ORGANIZER_ID, key=key)
        self.assertEqual(self.tx_count(visitor["id"]), 2)
        self.assertIsNone(second.unlocked_stamp)  # stamp already unlocked by the first sale

    def test_failed_checkout_does_not_burn_the_key(self) -> None:
        from fastapi import HTTPException

        visitor = self.new_visitor()
        key = str(uuid.uuid4())
        with self.assertRaises(HTTPException):
            self.checkout(self.checkout_payload("EV-NOPE00"), key=key)
        self.assertIsNone(
            self.query_one("SELECT 1 FROM public.idempotency_keys WHERE idempotency_key = %s", (key,))
        )
        # Retrying the same key with the corrected body works.
        self.checkout(self.checkout_payload(visitor["qr"]), key=key)
        self.assertEqual(self.tx_count(visitor["id"]), 1)

    def test_concurrent_requests_with_same_key_create_one_order(self) -> None:
        visitor = self.new_visitor()
        payload = self.checkout_payload(visitor["qr"])
        key = str(uuid.uuid4())
        results: list[Any] = []
        errors: list[BaseException] = []
        barrier = threading.Barrier(4)

        def worker() -> None:
            try:
                barrier.wait()
                results.append(self.checkout(payload, key=key))
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)

        self.assertEqual(errors, [])
        self.assertEqual(len(results), 4)
        self.assertEqual(self.tx_count(visitor["id"]), 1)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)

    def test_expired_keys_are_purged(self) -> None:
        from app.idempotency import purge_expired_idempotency_keys

        self.run_sql(
            """
            INSERT INTO public.idempotency_keys (user_id, idempotency_key, request_hash, status_code, response_body, created_at)
            VALUES (%s, 'stale-key', repeat('a', 64), 200, '{}'::JSONB, NOW() - INTERVAL '25 hours'),
                   (%s, 'fresh-key', repeat('b', 64), 200, '{}'::JSONB, NOW() - INTERVAL '1 hour')
            """,
            (MERCHANT_ID, MERCHANT_ID),
        )
        with self.request_conn() as conn:
            with conn.cursor() as cur:
                removed = purge_expired_idempotency_keys(cur)
        self.assertGreaterEqual(removed, 1)
        keys = {
            r["idempotency_key"]
            for r in self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row)
            .execute("SELECT idempotency_key FROM public.idempotency_keys WHERE user_id = %s", (MERCHANT_ID,))
            .fetchall()
        }
        self.assertNotIn("stale-key", keys)
        self.assertIn("fresh-key", keys)

    # ================================================ 2. server-side pricing
    def test_server_prices_catalog_lines_and_ignores_tampered_totals(self) -> None:
        visitor = self.new_visitor()
        tampered = self.checkout_payload(
            visitor["qr"],
            actual_amount_idr=2,  # client claims Rp 2
            items=[
                {"tenant_item_id": ITEM_SHIKISHI, "item_name": "FREE", "unit_price_idr": 1, "quantity": 2},
                {"tenant_item_id": ITEM_STICKERS, "item_name": "Holo", "unit_price_idr": 0, "quantity": 1},
            ],
        )
        res = self.checkout(tampered)
        # 2 x 75,000 + 1 x 25,000 from tenant_items, not the client's numbers.
        self.assertEqual(res.transaction.actual_amount_idr, 175_000)
        lines = {line.tenant_item_id: line for line in res.transaction.items}
        self.assertEqual(lines[ITEM_SHIKISHI].unit_price_idr, 75_000)
        self.assertEqual(lines[ITEM_SHIKISHI].subtotal_idr, 150_000)
        self.assertEqual(lines[ITEM_SHIKISHI].item_name_snapshot, "Shikishi Print")
        self.assertEqual(lines[ITEM_STICKERS].unit_price_idr, 25_000)
        # The booth is not told what this visitor spent across the event.
        self.assertEqual((res.participant.actual_spent_idr, res.participant.qr_code), (0, ""))
        spent = self.query_one(
            "SELECT actual_spent_idr FROM public.event_participants WHERE id = %s", (res.participant.id,)
        )
        self.assertEqual(spent["actual_spent_idr"], 175_000)
        stored = self.query_one(
            "SELECT SUM(subtotal_idr)::BIGINT AS total FROM public.transaction_items WHERE transaction_id = %s",
            (res.transaction.id,),
        )
        self.assertEqual(stored["total"], 175_000)

    def test_custom_amount_lines_and_keypad_sales(self) -> None:
        visitor = self.new_visitor()
        mixed = self.checkout(
            self.checkout_payload(
                visitor["qr"],
                actual_amount_idr=1,
                items=[
                    {"tenant_item_id": ITEM_STICKERS, "item_name": "x", "unit_price_idr": 1, "quantity": 1},
                    {"tenant_item_id": None, "item_name": "Tip jar", "unit_price_idr": 10_000, "quantity": 1},
                ],
            )
        )
        self.assertEqual(mixed.transaction.actual_amount_idr, 35_000)

        keypad = self.checkout(self.checkout_payload(visitor["qr"], actual_amount_idr=42_000, items=None))
        self.assertEqual(keypad.transaction.actual_amount_idr, 42_000)
        self.assertEqual([i.item_name_snapshot for i in keypad.transaction.items], ["Custom Amount"])

    def test_foreign_or_unknown_catalog_items_are_rejected(self) -> None:
        from fastapi import HTTPException

        visitor = self.new_visitor()
        for item_id in (ITEM_FOREIGN, str(uuid.uuid4()), "not-a-uuid"):
            with self.assertRaises(HTTPException) as ctx:
                self.checkout(
                    self.checkout_payload(
                        visitor["qr"],
                        items=[{"tenant_item_id": item_id, "item_name": "x", "unit_price_idr": 1, "quantity": 1}],
                    )
                )
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertEqual(ctx.exception.detail, "Checkout items must come from this booth's own menu.")
        self.assertEqual(self.tx_count(visitor["id"]), 0)

    # ================================================== 3. booth stamp guard
    def test_repeat_and_concurrent_checkouts_never_double_stamp(self) -> None:
        visitor = self.new_visitor()
        results: list[Any] = []
        errors: list[BaseException] = []
        barrier = threading.Barrier(4)

        def worker() -> None:
            try:
                barrier.wait()
                results.append(self.checkout(self.checkout_payload(visitor["qr"])))
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)

        self.assertEqual(errors, [])
        self.assertEqual(self.tx_count(visitor["id"]), 4)
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)
        self.assertEqual(sum(1 for r in results if r.unlocked_stamp is not None), 1)

    def test_stamp_insert_race_is_resolved_by_unique_index(self) -> None:
        """Bypasses the visitor row lock: two raw inserts race, exactly one wins."""
        visitor = self.new_visitor()
        sql = """
            INSERT INTO public.stamps (event_id, participant_id, tenant_event_id, stamp_type)
            VALUES (%s, %s, %s, 'booth')
            ON CONFLICT (participant_id, tenant_event_id)
                WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
                DO NOTHING
            RETURNING id
        """
        params = (ACTIVE_EVENT, visitor["id"], BOOTH_A01)
        conn_a = self.psycopg.connect(TEST_DB_URL, autocommit=False)
        conn_b = self.psycopg.connect(TEST_DB_URL, autocommit=False)
        try:
            row_a = conn_a.execute(sql, params).fetchone()
            row_b: list[Any] = []
            t = threading.Thread(target=lambda: row_b.append(conn_b.execute(sql, params).fetchone()))
            t.start()  # blocks on the unique index until A finishes
            t.join(timeout=0.5)
            self.assertTrue(t.is_alive())
            conn_a.commit()
            t.join(timeout=10)
            conn_b.commit()
        finally:
            conn_a.close()
            conn_b.close()
        self.assertIsNotNone(row_a)
        self.assertEqual(row_b, [None])
        self.assertEqual(self.booth_stamps(visitor["id"]), 1)

        with self.assertRaises(self.psycopg.errors.UniqueViolation):
            self.run_sql(
                "INSERT INTO public.stamps (event_id, participant_id, tenant_event_id, stamp_type) VALUES (%s, %s, %s, 'booth')",
                params,
            )

    # ==================================================== 4. void PIN guard
    def test_void_pin_rate_limit_returns_429_after_five_failures(self) -> None:
        from fastapi import HTTPException

        from app.sales import void_pin

        visitor = self.new_visitor()
        sale = self.checkout(self.checkout_payload(visitor["qr"]))

        with mock.patch.object(void_pin.hmac, "compare_digest", wraps=void_pin.hmac.compare_digest) as spy:
            for attempt in range(5):
                with self.assertRaises(HTTPException) as ctx:
                    self.reverse(sale.transaction.id, f"00000{attempt}")
                self.assertEqual(ctx.exception.status_code, 403)
                self.assertEqual(ctx.exception.detail, "INVALID_VOID_PIN: Invalid Organizer Admin PIN.")
            self.assertEqual(spy.call_count, 5)

            # 6th attempt is blocked BEFORE the PIN is compared, even with the right PIN.
            with self.assertRaises(HTTPException) as ctx:
                self.reverse(sale.transaction.id, "123456")
            self.assertEqual(ctx.exception.status_code, 429)
            self.assertTrue(ctx.exception.detail.startswith("VOID_PIN_LOCKED: Too many incorrect Void PIN attempts."))
            self.assertIn("Retry-After", ctx.exception.headers)
            self.assertEqual(spy.call_count, 5)

        status_row = self.query_one("SELECT status FROM public.transactions WHERE id = %s", (sale.transaction.id,))
        self.assertEqual(status_row["status"], "completed")

        # Once the lockout is over, a correct PIN voids and broadcasts.
        self.run_sql("UPDATE public.rate_limits SET expires_at = NOW() - INTERVAL '1 second'")
        voided = self.reverse(sale.transaction.id, "123456")
        self.assertEqual(voided.transaction.status, "voided")
        self.assertIn((ACTIVE_EVENT, "order.voided"), [(p[0], p[1]) for p in self.published])

    def test_organizer_void_without_pin_is_not_rate_limited(self) -> None:
        from app import limits, rate_limit

        visitor = self.new_visitor()
        sale = self.checkout(self.checkout_payload(visitor["qr"]))
        with self.request_conn() as conn:
            for _ in range(5):
                rate_limit.take(conn, limits.VOID_PIN.key(ORGANIZER_ID))
        voided = self.reverse(sale.transaction.id, None, user_id=ORGANIZER_ID)
        self.assertEqual(voided.transaction.status, "voided")

    # ======================================================= 5. live notices
    def test_checkout_commits_before_broadcasting(self) -> None:
        from app import live_events

        visitor = self.new_visitor()
        seen_committed: list[bool] = []

        def spy_publish(event_id, event_type, data=None):
            # A different connection must already see the row when we broadcast.
            row = self.query_one("SELECT 1 FROM public.transactions WHERE id = %s", (data["transaction_id"],))
            seen_committed.append(row is not None)

        with mock.patch.object(live_events.hub, "publish", side_effect=spy_publish):
            self.checkout(self.checkout_payload(visitor["qr"]))
        self.assertEqual(seen_committed, [True])

    def test_meetup_post_and_close_broadcast(self) -> None:
        from app.routers.meetups import close_meetup, create_meetup_message
        from app.schemas import CreateMeetupRequest

        organizer = self.load_user(ORGANIZER_ID)
        with self.request_conn() as conn:
            posted = create_meetup_message(
                ACTIVE_EVENT,
                CreateMeetupRequest.model_validate(
                    {
                        "message_type": "looking_for",
                        "target_character": "Frieren",
                        "target_location": "Main Stage",
                        "target_activity": "Photoshoot",
                    }
                ),
                organizer,
                conn,
            )
        with self.request_conn() as conn:
            close_meetup(ACTIVE_EVENT, posted.message.id, organizer, conn)
        types = [(p[1], p[2].get("message_id")) for p in self.published]
        self.assertIn(("meetup.created", posted.message.id), types)
        self.assertIn(("meetup.deleted", posted.message.id), types)

    # ================================================== 6. ledger pagination
    def _ledger(self, **kwargs: Any):
        from app.sales.routes.ledger import get_master_ledger

        with self.request_conn() as conn:
            return get_master_ledger(self.load_user(ORGANIZER_ID), conn, **kwargs)

    def test_ledger_pages_are_complete_ordered_and_flag_has_more(self) -> None:
        total = self.count("SELECT COUNT(*) FROM public.transactions", ())
        self.assertGreater(total, 7)

        seen: list[str] = []
        stamps: list[tuple[str, str]] = []
        cursor = None
        pages = 0
        while True:
            page = self._ledger(limit=7, cursor=cursor)
            pages += 1
            self.assertEqual(page.total_count, total)
            self.assertLessEqual(len(page.entries), 7)
            seen.extend(e.transaction.id for e in page.entries)
            stamps.extend((e.transaction.created_at, e.transaction.id) for e in page.entries)
            if not page.has_more:
                self.assertIsNone(page.next_cursor)
                break
            self.assertEqual(len(page.entries), 7)
            self.assertIsNotNone(page.next_cursor)
            cursor = page.next_cursor
            self.assertLess(pages, 100)

        self.assertEqual(len(seen), total)
        self.assertEqual(len(set(seen)), total)  # no repeats across pages
        self.assertEqual(stamps, sorted(stamps, reverse=True))  # newest first
        self.assertEqual(pages, -(-total // 7))

        first = self._ledger()
        self.assertEqual(first.limit, 25)
        self.assertEqual(first.has_more, total > 25)
        entry = first.entries[0]
        self.assertTrue(entry.event_name and entry.booth_number and entry.brand_name)
        self.assertTrue(entry.visitor_qr.startswith("EV-"))

    def test_ledger_filters_and_count(self) -> None:
        from fastapi import HTTPException

        archived_total = self.count("SELECT COUNT(*) FROM public.transactions WHERE event_id = %s", (ARCHIVED_EVENT,))
        page = self._ledger(event_id=ARCHIVED_EVENT, limit=100)
        self.assertEqual(page.total_count, archived_total)
        self.assertTrue(all(e.transaction.event_id == ARCHIVED_EVENT for e in page.entries))

        voided = self._ledger(status_filter="voided", limit=100)
        self.assertTrue(all(e.transaction.status == "voided" for e in voided.entries))
        self.assertEqual(
            voided.total_count, self.count("SELECT COUNT(*) FROM public.transactions WHERE status = 'voided'", ())
        )

        by_booth = self._ledger(q="a-01", limit=100)
        self.assertGreater(by_booth.total_count, 0)
        self.assertTrue(all("A-01" in e.booth_number.upper() for e in by_booth.entries))  # AA-01 matches too
        self.assertEqual(self._ledger(q="%", limit=5).total_count, 0)  # LIKE wildcards are literal

        with self.assertRaises(HTTPException) as ctx:
            self._ledger(cursor="garbage")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_scoped_bootstrap_only_returns_one_event(self) -> None:
        from app.events.routes.directory import list_events_bootstrap

        with self.request_conn() as conn:
            res = list_events_bootstrap(self.load_user(ORGANIZER_ID), conn, event_id=ACTIVE_EVENT)
        self.assertEqual([e.id for e in res.events], [ACTIVE_EVENT])
        self.assertTrue(res.tenant_events)
        self.assertTrue(all(te.event_id == ACTIVE_EVENT for te in res.tenant_events))
        self.assertTrue(all(tx.event_id == ACTIVE_EVENT for tx in res.transactions))
        self.assertTrue(all(m.event_id == ACTIVE_EVENT for m in res.meetups))
        brand_ids = {te.tenant_id for te in res.tenant_events}
        self.assertEqual({t.id for t in res.tenants}, brand_ids)

    # ===================================================== 7. error copy
    def test_unknown_visitor_qr_uses_visitor_copy(self) -> None:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            self.checkout(self.checkout_payload("ev-zz9zz9"))
        self.assertEqual(ctx.exception.status_code, 404)
        self.assertEqual(ctx.exception.detail, 'Visitor QR "EV-ZZ9ZZ9" is not registered in this event.')

    def test_view_mode_switch_without_booth_uses_tenant_copy(self) -> None:
        from fastapi import HTTPException

        from app.identity.routes.profile import switch_view_mode
        from app.schemas import SwitchViewModeRequest

        visitor = self.new_visitor()
        with self.request_conn() as conn:
            with self.assertRaises(HTTPException) as ctx:
                switch_view_mode(SwitchViewModeRequest(active_view_mode="merchant"), self.load_user(visitor["user_id"]), conn)
        self.assertEqual(ctx.exception.detail, "Unlock a Tenant booth first.")

    # ===================================================== migration 005
    def test_migration_005_upgrades_existing_database_in_place(self) -> None:
        migration = MIGRATION_005.read_text(encoding="utf-8")
        visitor = self.new_visitor()
        self.checkout(self.checkout_payload(visitor["qr"]), key="pre-upgrade-key")
        tx_before = self.count("SELECT COUNT(*) FROM public.transactions", ())

        # Simulate a Phase 6 database: no Phase 9 objects, old labels, placeholder copy.
        self.run_sql(
            """
            DROP TABLE public.idempotency_keys;
            DROP INDEX public.idx_transactions_event_created;
            DROP INDEX public.idx_transactions_created;
            DROP INDEX public.idx_chat_event_created_at;
            UPDATE public.user_types SET display_name = 'Buyer' WHERE code = 'buyer';
            UPDATE public.user_types SET display_name = 'Merchant' WHERE code = 'merchant';
            """
        )
        kyuu_id = str(uuid.uuid4())
        self.run_sql(
            "INSERT INTO public.events (id, name, description, status, admin_void_pin) VALUES (%s, 'kyuufest', '123', 'draft', '654321')",
            (kyuu_id,),
        )

        # Before 005 the API keeps serving checkouts; the key is simply ignored.
        before = self.checkout(self.checkout_payload(visitor["qr"]), key="no-table-yet")
        self.assertIsNotNone(before.transaction.id)

        self.run_sql(migration)
        self.run_sql(migration)  # idempotent

        for index in (
            "uq_idempotency_keys_user_key",
            "idx_transactions_event_created",
            "idx_transactions_created",
            "idx_chat_event_created_at",
            "uq_stamps_booth_per_participant",
        ):
            self.assertIsNotNone(self.query_one("SELECT to_regclass(%s) AS r", (f"public.{index}",))["r"], index)
        labels = {
            r["code"]: r["display_name"]
            for r in self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row)
            .execute("SELECT code, display_name FROM public.user_types")
            .fetchall()
        }
        self.assertEqual(labels["buyer"], "Visitor")
        self.assertEqual(labels["merchant"], "Tenant")
        kyuu = self.query_one("SELECT description FROM public.events WHERE id = %s", (kyuu_id,))
        self.assertIn("Indie art & cosplay festival", kyuu["description"])
        self.assertEqual(self.count("SELECT COUNT(*) FROM public.transactions", ()), tx_before + 1)  # no data lost

        # Keys work again after the upgrade.
        key = str(uuid.uuid4())
        payload = self.checkout_payload(visitor["qr"])
        self.checkout(payload, key=key)
        self.checkout(payload, key=key)
        self.assertEqual(self.tx_count(visitor["id"]), 3)
        self.run_sql("DELETE FROM public.events WHERE id = %s", (kyuu_id,))

    def test_migration_005_refuses_to_run_over_duplicate_stamps(self) -> None:
        visitor = self.new_visitor()
        self.run_sql("DROP INDEX public.uq_stamps_booth_per_participant")
        try:
            for _ in range(2):
                self.run_sql(
                    "INSERT INTO public.stamps (event_id, participant_id, tenant_event_id, stamp_type) VALUES (%s, %s, %s, 'booth')",
                    (ACTIVE_EVENT, visitor["id"], BOOTH_A01),
                )
            with self.assertRaises(self.psycopg.errors.RaiseException) as ctx:
                self.run_sql(MIGRATION_005.read_text(encoding="utf-8"))
            self.assertIn("duplicate booth stamps", str(ctx.exception))
            self.assertEqual(self.booth_stamps(visitor["id"]), 2)  # nothing deleted
        finally:
            self.run_sql("DELETE FROM public.stamps WHERE participant_id = %s", (visitor["id"],))
            self.run_sql(
                """
                CREATE UNIQUE INDEX IF NOT EXISTS uq_stamps_booth_per_participant
                    ON public.stamps (participant_id, tenant_event_id)
                    WHERE stamp_type = 'booth' AND tenant_event_id IS NOT NULL
                """
            )


if __name__ == "__main__":
    unittest.main()
