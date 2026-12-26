"""The whole app over HTTP on a real PostgreSQL database, for the DB tests.

Skipped unless RALLYPOS_TEST_DATABASE_URL names a DISPOSABLE database whose
name contains "test": every test drops its public schema and rebuilds it.
"""

from __future__ import annotations

import dataclasses
import json
import os
import unittest
import uuid
from collections import defaultdict
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

import httpx
from fastapi.testclient import TestClient

from app import config
from app.database import get_db, get_db_scope
from app.identity.tokens import create_access_token
from app.main import app
from app.repositories import standings_repository
from app.repositories.standings_repository import ALL_TIME_EVENT_KEY

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = Path(__file__).resolve().parents[1] / "sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ARCHIVED_EVENT = "10000000-0000-4000-8000-000000000001"
ORGANIZER = "20000000-0000-4000-8000-000000000001"
KITSUNE = "20000000-0000-4000-8000-000000000101"
PIXEL_NEKO = "20000000-0000-4000-8000-000000000102"
KITSUNE_BRAND = "31000000-0000-4000-8000-000000000001"
KITSUNE_BOOTH = "30000000-0000-4000-8000-000000000101"
PIXEL_BOOTH = "30000000-0000-4000-8000-000000000102"
STARLIGHT_BOOTH = "30000000-0000-4000-8000-000000000104"
VOID_PIN = "123456"


def bounties_on() -> Any:
    """Patch: this server runs with ENABLE_BOUNTIES=true."""
    return mock.patch.object(config, "settings", dataclasses.replace(config.settings, bounties_enabled=True))


@unittest.skipUnless(
    TEST_DB_URL and "test" in TEST_DB_URL.rsplit("/", 1)[-1].split("?", 1)[0].lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class LiveDbCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)

    def setUp(self) -> None:
        from app import live_events
        from app.sales import checkout

        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((SQL_DIR / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((SQL_DIR / "seed.sql").read_text(encoding="utf-8"))
        for patcher in (
            mock.patch.object(checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0)),
            mock.patch.object(live_events.hub, "publish", lambda *a, **k: None),
            mock.patch.object(standings_repository, "_standings_seen", False),
            mock.patch.object(standings_repository, "_event_standings_seen", False),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

        def request_db() -> Iterator[Any]:
            with self.request_conn() as conn:
                yield conn

        app.dependency_overrides[get_db] = request_db
        app.dependency_overrides[get_db_scope] = lambda: self.request_conn
        self.addCleanup(app.dependency_overrides.clear)
        self.client = TestClient(app)

    # ------------------------------------------------------------------ helpers
    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row)
        try:
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def sql(self, statement: str, params: Any = ()) -> list[dict[str, Any]]:
        with self.request_conn() as conn:
            cur = conn.execute(statement, params or None)
            return cur.fetchall() if cur.description else []

    def send(self, method: str, path: str, user: str | None, **kwargs: Any) -> httpx.Response:
        headers = dict(kwargs.pop("headers", {}))
        if user:
            headers["Authorization"] = f"Bearer {create_access_token({'id': user, 'email': 'x@test.local'})}"
        return self.client.request(method, path, headers=headers, **kwargs)

    def call(self, method: str, path: str, user: str | None, status: int = 200, **kwargs: Any) -> Any:
        response = self.send(method, path, user, **kwargs)
        self.assertEqual(response.status_code, status, f"{method} {path}: {response.text}")
        return response.json() if response.content else None

    def newcomer(self, name: str | None = None, *, anonymous: bool = False, avatar: str | None = None) -> SimpleNamespace:
        """An account that never checked in anywhere."""
        person = SimpleNamespace(id=str(uuid.uuid4()), name=name or f"Fan{uuid.uuid4().hex[:8]}")
        (row,) = self.sql(
            """INSERT INTO public.users (id, email, username, password_hash, anonymous_leaderboard, avatar_url,
                                         email_verified_at)
               VALUES (%s, %s, %s, 'OAUTH_KYUUCON', %s, %s, NOW()) RETURNING user_qr_code""",
            (person.id, f"{person.name.lower()}@fans.test", person.name, anonymous, avatar),
        )
        person.qr = row["user_qr_code"]
        return person

    def sale(self, qr: str | None, amount: int, booth: str = KITSUNE_BOOTH, status: int = 200) -> Any:
        body = {
            "client_tx_id": f"tx-{uuid.uuid4()}", "event_id": ACTIVE_EVENT, "tenant_event_id": booth,
            "buyer_qr_code": qr, "actual_amount_idr": amount, "items": None,
        }
        return self.call("POST", "/api/pos/checkout", ORGANIZER, status, json=body)

    def claim(self, token: str, user: str, status: int = 200) -> Any:
        return self.call("POST", "/api/orders/claim", user, status, json={"claim_token": token})

    def void(self, transaction_id: str, user: str = KITSUNE, status: int = 200) -> Any:
        return self.call(
            "POST", "/api/pos/reverse", user, status,
            json={"transaction_id": transaction_id, "admin_void_pin": VOID_PIN},
        )

    def set_mode(self, mode: str) -> None:
        self.call("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}", ORGANIZER, json={"check_in_mode": mode})

    def settings(self, status: int = 200, *, user: str = KITSUNE, booth: str = KITSUNE_BOOTH, **body: Any) -> Any:
        return self.call("PATCH", f"/api/booths/{booth}/supporters/settings", user, status, json=body)

    def board_path(self, scope: str = "event", booth: str = KITSUNE_BOOTH, event: str = ACTIVE_EVENT) -> str:
        return f"/api/events/{event}/booths/{booth}/fanmeet?scope={scope}"

    def board(self, scope: str = "event", booth: str = KITSUNE_BOOTH) -> Any:
        return self.call("GET", self.board_path(scope, booth), None)

    def me(self, user: str, scope: str = "event") -> Any:
        return self.call("GET", f"/api/events/{ACTIVE_EVENT}/booths/{KITSUNE_BOOTH}/fanmeet/me?scope={scope}", user)

    def leaderboard(self, event: str = ACTIVE_EVENT) -> Any:
        return self.call("GET", f"/api/events/{event}/leaderboard", None)["entries"]

    def participant(self, user_id: str, event: str = ACTIVE_EVENT) -> dict[str, Any] | None:
        rows = self.sql(
            "SELECT * FROM public.event_participants WHERE event_id = %s AND user_id = %s", (event, user_id)
        )
        self.assertLessEqual(len(rows), 1)
        return rows[0] if rows else None

    def assert_rollups_match_the_sales(self) -> None:
        """Both tables against a from-scratch count of the ledger."""
        sales = self.sql(
            """
            SELECT tx.*, ep.user_id, te.tenant_id,
                   COALESCE((SELECT SUM(quantity) FROM public.transaction_items ti WHERE ti.transaction_id = tx.id), 0)
                       AS items
            FROM public.transactions tx
            JOIN public.event_participants ep ON ep.id = tx.participant_id
            JOIN public.tenant_events te ON te.id = tx.tenant_event_id
            WHERE tx.status = 'completed'
            """
        )
        boards: dict[tuple[str, ...], list[dict[str, Any]]] = defaultdict(list)
        visitors: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for tx in sales:
            user, brand, event = str(tx["user_id"]), str(tx["tenant_id"]), str(tx["event_id"])
            boards["event", brand, event, user].append(tx)
            boards["all_time", brand, ALL_TIME_EVENT_KEY, user].append(tx)
            visitors[event, user].append(tx)

        def summary(rows: list[dict[str, Any]]) -> tuple[Any, ...]:
            times = [r["created_at"] for r in rows]
            return sum(r["actual_amount_idr"] for r in rows), min(times), max(times)

        self.assertEqual(
            {
                (r["scope_type"], str(r["brand_id"]), str(r["event_id_key"]), str(r["user_id"])): (
                    r["total_spend_idr"], r["first_tx_at"], r["last_tx_at"], r["transaction_count"], r["items_count"])
                for r in self.sql("SELECT * FROM public.booth_supporter_standings")
            },
            {key: (*summary(rows), len(rows), sum(r["items"] for r in rows)) for key, rows in boards.items()},
        )

        stamps = {
            str(r["participant_id"]): r["n"]
            for r in self.sql("SELECT participant_id, COUNT(*) AS n FROM public.stamps GROUP BY 1")
        }
        self.assertEqual(
            {
                (str(r["event_id"]), str(r["user_id"])): (
                    r["total_spend_idr"], r["first_tx_at"], r["last_tx_at"], r["unique_stamps"])
                for r in self.sql("SELECT * FROM public.event_user_standings")
            },
            {
                key: (*summary(rows), stamps.get(str(rows[0]["participant_id"]), 0))
                for key, rows in visitors.items()
            },
        )

    def my_pass(self, user_id: str) -> Any:
        boot = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", user_id)
        return next(p for p in boot["participants"] if p["user_id"] == user_id)

    def joined(self) -> SimpleNamespace:
        person = self.newcomer()
        self.sale(person.qr, 20_000)
        return person

    def plan_scan(self, sql: str, params: dict[str, Any], table: str) -> dict[str, Any]:
        """How PostgreSQL really read `table`: the scan node of EXPLAIN ANALYZE."""
        with self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row) as conn:
            raw = conn.execute(f"EXPLAIN (ANALYZE, FORMAT JSON) {sql}", params).fetchone()["QUERY PLAN"]
        todo = [(raw if isinstance(raw, list) else json.loads(raw))[0]["Plan"]]
        while todo:
            node = todo.pop()
            if node.get("Relation Name") == table:
                return node
            todo += node.get("Plans", [])
        raise AssertionError(f"{table} is not in the plan")

    def shape(self) -> dict[str, set[tuple[Any, ...]]]:
        queries = {
            "columns": """SELECT table_name, column_name, data_type, is_nullable, column_default
                          FROM information_schema.columns WHERE table_schema = 'public'""",
            "constraints": """SELECT conrelid::regclass::TEXT, conname, pg_get_constraintdef(oid)
                              FROM pg_constraint WHERE connamespace = 'public'::regnamespace""",
            "indexes": "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'",
            "triggers": "SELECT tgrelid::regclass::TEXT, tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal",
        }
        return {name: {tuple(row.values()) for row in self.sql(sql)} for name, sql in queries.items()}
