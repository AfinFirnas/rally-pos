"""Phase 13 per-SKU stock tracking & Sold Out (real PostgreSQL).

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
MIGRATION_011 = SQL_DIR / "migrations" / "011_phase13_item_stock.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # owns brand 31..01 / booth A-01
BRAND_A01 = "31000000-0000-4000-8000-000000000001"
BOOTH_A01 = "30000000-0000-4000-8000-000000000101"
ITEM_SHIKISHI = "50000000-0000-4000-8000-000000000001"  # 75,000 (sorts before STICKERS)
ITEM_STICKERS = "50000000-0000-4000-8000-000000000101"  # 25,000
ITEM_ARTBOOK = "50000000-0000-4000-8000-000000000102"  # 150,000


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase13ItemStockDbTests(unittest.TestCase):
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
        from app.sales.void_pin import void_pin_limiter

        void_pin_limiter.reset()
        patcher = mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0))
        patcher.start()
        self.addCleanup(patcher.stop)
        publish_patcher = mock.patch.object(live_events.hub, "publish", side_effect=lambda *a, **k: None)
        publish_patcher.start()
        self.addCleanup(publish_patcher.stop)
        # Every test starts with the whole menu unlimited.
        self.run_sql("UPDATE public.tenant_items SET stock_qty = NULL")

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

    def stock(self, item_id: str) -> int | None:
        row = self.query_one("SELECT stock_qty FROM public.tenant_items WHERE id = %s", (item_id,))
        assert row is not None
        return row["stock_qty"]

    def set_stock(self, item_id: str, qty: int | None) -> None:
        self.run_sql("UPDATE public.tenant_items SET stock_qty = %s WHERE id = %s", (qty, item_id))

    def new_visitor(self) -> dict[str, Any]:
        user_id = str(uuid.uuid4())
        participant_id = str(uuid.uuid4())
        qr = "EV-" + uuid.uuid4().hex[:6].upper().replace("O", "0")
        suffix = uuid.uuid4().hex[:8]
        self.run_sql(
            "INSERT INTO public.users (id, email, username, password_hash) VALUES (%s, %s, %s, 'DEMO_HASH_test')",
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

    def line(self, item_id: str, qty: int) -> dict[str, Any]:
        return {"tenant_item_id": item_id, "item_name": "client name ignored", "unit_price_idr": 1, "quantity": qty}

    def payload(self, lines: list[dict[str, Any]], *, qr: str | None = None, **overrides: Any):
        from app.schemas import PosCheckoutRequest

        body = {
            "client_tx_id": f"test-{uuid.uuid4()}",
            "event_id": ACTIVE_EVENT,
            "tenant_event_id": BOOTH_A01,
            "buyer_qr_code": qr if qr is not None else self.new_visitor()["qr"],
            "actual_amount_idr": 1,
            "items": lines,
        }
        body.update(overrides)
        return PosCheckoutRequest.model_validate(body)

    def checkout(self, payload, *, key: str | None = None):
        from app.sales.routes.pos import pos_checkout

        with self.request_conn() as conn:
            return pos_checkout(payload, self.load_user(MERCHANT_ID), conn, idempotency_key=key)

    def reverse(self, transaction_id: str):
        from app.sales.routes.pos import pos_reverse
        from app.schemas import PosReverseRequest

        with self.request_conn() as conn:
            return pos_reverse(
                PosReverseRequest(transaction_id=transaction_id, admin_void_pin="123456"),
                self.load_user(MERCHANT_ID),
                conn,
            )

    def create_item(self, **body: Any):
        from app.sales.routes.brands import create_menu_item
        from app.schemas import CreateBoothItemRequest

        with self.request_conn() as conn:
            return create_menu_item(
                BRAND_A01,
                CreateBoothItemRequest.model_validate({"item_name": "Stock Test", "price_idr": 10_000, **body}),
                self.load_user(MERCHANT_ID),
                conn,
            ).item

    def update_item(self, item_id: str, body: dict[str, Any]):
        from app.sales.routes.brands import update_menu_item
        from app.schemas import UpdateBoothItemRequest

        with self.request_conn() as conn:
            return update_menu_item(
                BRAND_A01,
                item_id,
                UpdateBoothItemRequest.model_validate(body),
                self.load_user(MERCHANT_ID),
                conn,
            ).item

    def tx_count(self) -> int:
        row = self.query_one("SELECT COUNT(*)::INT AS n FROM public.transactions")
        assert row is not None
        return int(row["n"])

    def assert_out_of_stock(self, fn, *args, **kwargs) -> dict[str, Any]:
        from app.sales.stock import OutOfStockError

        with self.assertRaises(OutOfStockError) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, 409)
        return {"detail": ctx.exception.detail, **ctx.exception.stock}

    # ============================================================ 1. catalog CRUD
    def test_create_item_with_null_positive_and_zero_stock(self) -> None:
        self.assertIsNone(self.create_item().stock_qty)
        self.assertIsNone(self.create_item(stock_qty=None).stock_qty)
        self.assertEqual(self.create_item(stock_qty=12).stock_qty, 12)
        self.assertEqual(self.create_item(stock_qty=0).stock_qty, 0)

    def test_negative_stock_is_rejected(self) -> None:
        from pydantic import ValidationError

        from app.schemas import CreateBoothItemRequest, UpdateBoothItemRequest

        with self.assertRaises(ValidationError):
            CreateBoothItemRequest.model_validate({"item_name": "X", "price_idr": 1, "stock_qty": -1})
        with self.assertRaises(ValidationError):
            UpdateBoothItemRequest.model_validate({"stock_qty": -5})
        # The DB constraint is the last line of defence.
        with self.assertRaises(self.psycopg.errors.CheckViolation):
            self.set_stock(ITEM_ARTBOOK, -1)

    def test_update_sets_restocks_clears_and_omits_stock(self) -> None:
        item = self.create_item(stock_qty=3)
        self.assertEqual(self.update_item(item.id, {"stock_qty": 0}).stock_qty, 0)
        self.assertEqual(self.update_item(item.id, {"stock_qty": 10}).stock_qty, 10)
        # Omitted: other edits leave stock alone.
        updated = self.update_item(item.id, {"price_idr": 12_000})
        self.assertEqual((updated.price_idr, updated.stock_qty), (12_000, 10))
        # null: back to unlimited.
        self.assertIsNone(self.update_item(item.id, {"stock_qty": None}).stock_qty)

    # ================================================== 2. checkout deduction
    def test_checkout_deducts_and_flips_item_to_sold_out(self) -> None:
        self.set_stock(ITEM_STICKERS, 2)
        res = self.checkout(self.payload([self.line(ITEM_STICKERS, 2)]))
        self.assertEqual(self.stock(ITEM_STICKERS), 0)
        self.assertEqual({i.id: i.stock_qty for i in res.stock_items}, {ITEM_STICKERS: 0})

    def test_untracked_and_custom_amount_lines_are_unaffected(self) -> None:
        self.set_stock(ITEM_STICKERS, 5)
        custom = {"tenant_item_id": None, "item_name": "Custom Amount", "unit_price_idr": 9_000, "quantity": 3}
        res = self.checkout(self.payload([self.line(ITEM_SHIKISHI, 4), self.line(ITEM_STICKERS, 1), custom]))
        self.assertIsNone(self.stock(ITEM_SHIKISHI))
        self.assertEqual(self.stock(ITEM_STICKERS), 4)
        self.assertEqual(
            {i.id: i.stock_qty for i in res.stock_items}, {ITEM_SHIKISHI: None, ITEM_STICKERS: 4}
        )

    def test_walk_up_checkout_deducts_too(self) -> None:
        self.set_stock(ITEM_STICKERS, 3)
        self.checkout(self.payload([self.line(ITEM_STICKERS, 1)], qr=""))
        self.assertEqual(self.stock(ITEM_STICKERS), 2)

    def test_more_than_remaining_is_409_naming_the_item(self) -> None:
        self.set_stock(ITEM_STICKERS, 2)
        before = self.tx_count()
        err = self.assert_out_of_stock(self.checkout, self.payload([self.line(ITEM_STICKERS, 3)]))
        self.assertEqual(err["code"], "OUT_OF_STOCK")
        self.assertEqual((err["tenant_item_id"], err["requested_qty"], err["available_qty"]), (ITEM_STICKERS, 3, 2))
        self.assertIn("Holo Sticker Pack", err["detail"])
        self.assertIn("Only 2", err["detail"])
        self.assertEqual(self.stock(ITEM_STICKERS), 2)
        self.assertEqual(self.tx_count(), before)

    def test_sold_out_item_is_409(self) -> None:
        self.set_stock(ITEM_STICKERS, 0)
        err = self.assert_out_of_stock(self.checkout, self.payload([self.line(ITEM_STICKERS, 1)]))
        self.assertEqual(err["available_qty"], 0)
        self.assertIn("sold out", err["detail"])

    def test_split_lines_of_one_item_are_summed(self) -> None:
        self.set_stock(ITEM_STICKERS, 3)
        self.assert_out_of_stock(
            self.checkout, self.payload([self.line(ITEM_STICKERS, 2), self.line(ITEM_STICKERS, 2)])
        )
        self.assertEqual(self.stock(ITEM_STICKERS), 3)

    def test_multi_item_cart_rolls_back_every_deduction(self) -> None:
        # SHIKISHI's id sorts first, so its decrement runs (and must be undone)
        # before STICKERS fails.
        self.set_stock(ITEM_SHIKISHI, 5)
        self.set_stock(ITEM_STICKERS, 1)
        before = self.tx_count()
        self.assert_out_of_stock(
            self.checkout, self.payload([self.line(ITEM_STICKERS, 2), self.line(ITEM_SHIKISHI, 1)])
        )
        self.assertEqual((self.stock(ITEM_SHIKISHI), self.stock(ITEM_STICKERS)), (5, 1))
        self.assertEqual(self.tx_count(), before)

    def test_idempotent_retry_never_double_deducts(self) -> None:
        from fastapi.responses import JSONResponse

        self.set_stock(ITEM_STICKERS, 5)
        payload = self.payload([self.line(ITEM_STICKERS, 2)])
        key = str(uuid.uuid4())
        first = self.checkout(payload, key=key)
        self.assertEqual(self.stock(ITEM_STICKERS), 3)

        replay = self.checkout(payload, key=key)
        self.assertIsInstance(replay, JSONResponse)
        self.assertEqual(self.stock(ITEM_STICKERS), 3)

        # Same client_tx_id without a key (offline-queue replay): same order, no deduction.
        again = self.checkout(payload)
        self.assertEqual(again.transaction.id, first.transaction.id)
        self.assertEqual(self.stock(ITEM_STICKERS), 3)
        self.assertEqual({i.id: i.stock_qty for i in again.stock_items}, {ITEM_STICKERS: 3})

    def test_replay_of_a_sale_succeeds_even_after_item_sold_out(self) -> None:
        self.set_stock(ITEM_STICKERS, 1)
        payload = self.payload([self.line(ITEM_STICKERS, 1)])
        first = self.checkout(payload)
        self.assertEqual(self.stock(ITEM_STICKERS), 0)
        self.assertEqual(self.checkout(payload).transaction.id, first.transaction.id)
        self.assertEqual(self.stock(ITEM_STICKERS), 0)

    # ======================================================= 3. void restores
    def test_void_restores_tracked_stock_and_leaves_unlimited_null(self) -> None:
        self.set_stock(ITEM_STICKERS, 2)
        res = self.checkout(self.payload([self.line(ITEM_STICKERS, 2), self.line(ITEM_SHIKISHI, 1)]))
        self.assertEqual(self.stock(ITEM_STICKERS), 0)

        voided = self.reverse(res.transaction.id)
        self.assertEqual(self.stock(ITEM_STICKERS), 2)
        self.assertIsNone(self.stock(ITEM_SHIKISHI))
        self.assertEqual(
            {i.id: i.stock_qty for i in voided.stock_items}, {ITEM_STICKERS: 2, ITEM_SHIKISHI: None}
        )

    def test_void_adds_back_onto_a_restock(self) -> None:
        self.set_stock(ITEM_STICKERS, 3)
        res = self.checkout(self.payload([self.line(ITEM_STICKERS, 3)]))
        self.set_stock(ITEM_STICKERS, 10)  # restocked while sold out
        self.reverse(res.transaction.id)
        self.assertEqual(self.stock(ITEM_STICKERS), 13)

    def test_void_after_switching_item_to_unlimited_keeps_it_unlimited(self) -> None:
        self.set_stock(ITEM_STICKERS, 3)
        res = self.checkout(self.payload([self.line(ITEM_STICKERS, 1)]))
        self.set_stock(ITEM_STICKERS, None)
        self.reverse(res.transaction.id)
        self.assertIsNone(self.stock(ITEM_STICKERS))

    def test_walk_up_void_restores(self) -> None:
        self.set_stock(ITEM_STICKERS, 1)
        res = self.checkout(self.payload([self.line(ITEM_STICKERS, 1)], qr=""))
        self.assertEqual(self.stock(ITEM_STICKERS), 0)
        self.reverse(res.transaction.id)
        self.assertEqual(self.stock(ITEM_STICKERS), 1)

    # ===================================================== 4. buyer privacy
    def test_visitors_never_receive_menus_or_stock(self) -> None:
        from app.events.routes.directory import get_event_detail, list_events_bootstrap

        self.set_stock(ITEM_STICKERS, 7)
        visitor = self.load_user(self.new_visitor()["user_id"])
        with self.request_conn() as conn:
            for viewer in (None, visitor):
                self.assertEqual(list_events_bootstrap(viewer, conn, None).tenant_items, [])
                self.assertEqual(list_events_bootstrap(viewer, conn, ACTIVE_EVENT).tenant_items, [])
                self.assertEqual(get_event_detail(ACTIVE_EVENT, viewer, conn).tenant_items, [])

    def test_merchant_sees_only_own_menu_and_organizer_sees_all(self) -> None:
        from app.events.routes.directory import get_event_detail, list_events_bootstrap

        self.set_stock(ITEM_STICKERS, 7)
        merchant = self.load_user(MERCHANT_ID)
        organizer = self.load_user(ORGANIZER_ID)
        with self.request_conn() as conn:
            own = list_events_bootstrap(merchant, conn, ACTIVE_EVENT).tenant_items
            self.assertTrue(own)
            self.assertEqual({i.tenant_id for i in own}, {BRAND_A01})
            self.assertEqual({i.id: i.stock_qty for i in own}[ITEM_STICKERS], 7)
            self.assertEqual(
                {i.tenant_id for i in get_event_detail(ACTIVE_EVENT, merchant, conn).tenant_items}, {BRAND_A01}
            )
            everyone = list_events_bootstrap(organizer, conn, ACTIVE_EVENT).tenant_items
            self.assertGreater(len({i.tenant_id for i in everyone}), 1)

    # =================================================== 5. error envelope
    def test_409_body_carries_structured_stock_payload(self) -> None:
        import asyncio
        import json

        from app.sales.stock import OutOfStockError
        from app.main import http_exception_handler

        exc = OutOfStockError(tenant_item_id=ITEM_STICKERS, item_name="Holo Sticker Pack", requested_qty=3, available_qty=1)
        res = asyncio.run(http_exception_handler(None, exc))  # type: ignore[arg-type]
        body = json.loads(res.body)
        self.assertEqual(res.status_code, 409)
        self.assertEqual(body["error"], 'Only 1 of "Holo Sticker Pack" left in stock.')
        self.assertEqual(body["stock"]["available_qty"], 1)

    # ==================================================== 6. migration 011
    def test_migration_011_is_idempotent_and_adds_the_guard(self) -> None:
        sql = MIGRATION_011.read_text(encoding="utf-8")
        # On a pre-Phase-13 table (no column, no constraint), then twice more.
        self.run_sql("ALTER TABLE public.tenant_items DROP COLUMN stock_qty")
        try:
            for _ in range(3):
                self.run_sql(sql)
        finally:
            self.run_sql("ALTER TABLE public.tenant_items ADD COLUMN IF NOT EXISTS stock_qty INTEGER")
        self.assertIsNone(self.stock(ITEM_STICKERS))  # existing items stay unlimited
        row = self.query_one(
            "SELECT COUNT(*)::INT AS n FROM pg_constraint WHERE conname = 'chk_tenant_items_stock_qty_nonneg'"
        )
        assert row is not None
        self.assertEqual(row["n"], 1)
        with self.assertRaises(self.psycopg.errors.CheckViolation):
            self.set_stock(ITEM_STICKERS, -1)


if __name__ == "__main__":
    unittest.main()
