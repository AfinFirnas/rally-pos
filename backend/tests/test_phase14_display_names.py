"""Phase 14: strictly unique display names + live availability check.

Pure tests run everywhere. The DB class is skipped unless
RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE *test* database (it drops and
recreates the public schema).
"""

from __future__ import annotations

import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Iterator

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

from fastapi import HTTPException  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.account import DISPLAY_NAME_TAKEN  # noqa: E402
from app.routers import auth as auth_router  # noqa: E402
from app.schemas import RegisterRequest  # noqa: E402
from test_phase5_account_settings import FakeConn, no_db  # noqa: E402

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_012 = SQL_DIR / "migrations" / "012_unique_display_name.sql"
BUYER_ID = "20000000-0000-4000-8000-000000000201"  # RizkyPratama
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # KitsuneInk


def fake_request(host: str = "203.0.113.7") -> Any:
    return SimpleNamespace(client=SimpleNamespace(host=host))


@pytest.fixture(autouse=True)
def _reset_limiter() -> Iterator[None]:
    auth_router.display_name_check_limiter.reset()
    yield
    auth_router.display_name_check_limiter.reset()


# ============================================================================
# Pure: request validation, availability endpoint, rate limit
# ============================================================================


def test_register_request_trims_and_enforces_2_to_32_chars() -> None:
    req = RegisterRequest(email="a@b.id", username="  Night   Owl  ", password="pw1234")
    assert req.username == "Night Owl"
    for bad in ("x", "x" * 33, "   "):
        with pytest.raises(ValidationError, match="2-32"):
            RegisterRequest(email="a@b.id", username=bad, password="pw1234")


@pytest.mark.parametrize("name", ["", "a", "y" * 33, "Anonymous"])
def test_availability_rejects_bad_format_without_touching_the_db(name: str) -> None:
    res = auth_router.display_name_available(fake_request(), name, FakeConn(no_db))  # type: ignore[arg-type]
    assert res.available is False and res.reason


def test_availability_reports_only_available_and_reason() -> None:
    def taken(sql: str, params: tuple[Any, ...]) -> Any:
        assert "LOWER(TRIM(username)) = LOWER(TRIM(%s))" in sql
        return [{"?column?": 1}]

    res = auth_router.display_name_available(fake_request(), "rizkypratama", FakeConn(taken))  # type: ignore[arg-type]
    assert res.model_dump() == {"available": False, "reason": DISPLAY_NAME_TAKEN}

    free = auth_router.display_name_available(fake_request(), "Fresh Name", FakeConn(lambda s, p: []))  # type: ignore[arg-type]
    assert free.model_dump() == {"available": True, "reason": None}


def test_availability_is_rate_limited_per_client() -> None:
    conn = FakeConn(lambda s, p: [])
    for _ in range(auth_router.DISPLAY_NAME_CHECK_MAX_REQUESTS):
        auth_router.display_name_available(fake_request("198.51.100.1"), "Someone", conn)  # type: ignore[arg-type]
    with pytest.raises(HTTPException) as ctx:
        auth_router.display_name_available(fake_request("198.51.100.1"), "Someone", conn)  # type: ignore[arg-type]
    assert ctx.value.status_code == 429
    # Another client is unaffected.
    auth_router.display_name_available(fake_request("198.51.100.2"), "Someone", conn)  # type: ignore[arg-type]


def test_register_rejects_taken_display_name_with_409() -> None:
    def handler(sql: str, params: tuple[Any, ...]) -> Any:
        if sql.startswith("SELECT id FROM public.users WHERE LOWER(email)"):
            return []
        if sql.startswith("SELECT 1 FROM public.users"):
            return [{"?column?": 1}]
        return no_db(sql, params)

    with pytest.raises(HTTPException) as ctx:
        auth_router.register(
            RegisterRequest(email="new@x.id", username="rizkypratama", password="pw1234"),
            FakeConn(handler),  # type: ignore[arg-type]
        )
    assert ctx.value.status_code == 409 and ctx.value.detail == DISPLAY_NAME_TAKEN


def test_migration_012_and_schema_define_the_same_unique_index() -> None:
    expected = "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_display_name_lower"
    assert expected in MIGRATION_012.read_text(encoding="utf-8")
    assert expected in (SQL_DIR / "schema.sql").read_text(encoding="utf-8")
    assert "ON public.users (LOWER(TRIM(username)))" in MIGRATION_012.read_text(encoding="utf-8")


# ============================================================================
# Real PostgreSQL
# ============================================================================


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase14DisplayNameDbTests(unittest.TestCase):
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
        auth_router.display_name_check_limiter.reset()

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

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.security import _fetch_user_by_id

        with self.request_conn() as conn:
            user = _fetch_user_by_id(conn, user_id)
        assert user is not None
        return user

    def available(self, name: str) -> Any:
        with self.request_conn() as conn:
            return auth_router.display_name_available(fake_request(), name, conn)

    def register(self, email: str, username: str) -> Any:
        with self.request_conn() as conn:
            return auth_router.register(
                RegisterRequest(email=email, username=username, password="pw1234"), conn
            )

    def assert_409(self, fn: Any, *args: Any) -> None:
        with self.assertRaises(HTTPException) as ctx:
            fn(*args)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(ctx.exception.detail, DISPLAY_NAME_TAKEN)

    def test_availability_endpoint(self) -> None:
        for taken in ("RizkyPratama", "rizkypratama", "  RIZKYPRATAMA "):
            res = self.available(taken)
            self.assertEqual(res.model_dump(), {"available": False, "reason": DISPLAY_NAME_TAKEN})
        self.assertEqual(self.available("Totally Unused 42").model_dump(), {"available": True, "reason": None})

    def test_register_rejects_case_insensitive_duplicates(self) -> None:
        self.assert_409(self.register, "dup1@test.id", "rizkypratama")
        self.assert_409(self.register, "dup2@test.id", "  RizkyPratama  ")
        res = self.register("fresh14@test.id", "  Fresh Fourteen ")
        self.assertEqual(res.user.username, "Fresh Fourteen")
        self.assert_409(self.register, "fresh14b@test.id", "fresh fourteen")

    def test_profile_rename_rejects_case_insensitive_duplicates(self) -> None:
        from app.routers.auth import update_me
        from app.schemas import UpdateProfileRequest

        def rename(user_id: str, name: str) -> Any:
            with self.request_conn() as conn:
                return update_me(UpdateProfileRequest(username=name), self.load_user(user_id), conn)

        self.assert_409(rename, MERCHANT_ID, "RIZKYPRATAMA")
        # Changing only your own name's case is fine.
        res = rename(BUYER_ID, "rizkypratama")
        self.assertEqual(res.user.username, "rizkypratama")
        rename(BUYER_ID, "RizkyPratama")

    def test_unique_index_backs_up_the_api(self) -> None:
        with self.assertRaises(self.psycopg.errors.UniqueViolation):
            self.run_sql(
                """
                INSERT INTO public.users (id, email, username, password_hash)
                VALUES (gen_random_uuid(), 'raw@test.id', ' kitsuneink ', 'x')
                """
            )

    def test_migration_012_resolves_collisions_and_is_idempotent(self) -> None:
        self.run_sql("DROP INDEX public.idx_users_display_name_lower")
        self.run_sql(
            """
            INSERT INTO public.users (id, email, username, password_hash, created_at)
            VALUES ('29999999-0000-4000-8000-000000000001', 'clash@test.id', 'PIXELNEKO', 'x', NOW())
            """
        )
        migration = MIGRATION_012.read_text(encoding="utf-8")
        self.run_sql(migration)
        self.run_sql(migration)  # re-running is a no-op

        with self.request_conn() as conn:
            original = conn.execute(
                "SELECT username FROM public.users WHERE id = '20000000-0000-4000-8000-000000000102'"
            ).fetchone()
            renamed = conn.execute(
                "SELECT username FROM public.users WHERE id = '29999999-0000-4000-8000-000000000001'"
            ).fetchone()
            index = conn.execute(
                "SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_users_display_name_lower'"
            ).fetchone()
            dupes = conn.execute(
                """
                SELECT LOWER(TRIM(username)) AS k FROM public.users
                GROUP BY 1 HAVING COUNT(*) > 1
                """
            ).fetchall()
        assert original and renamed and index
        self.assertEqual(original["username"], "PixelNeko")  # the older account keeps it
        self.assertEqual(renamed["username"], "PIXELNEKO_299999")
        self.assertIn("UNIQUE", index["indexdef"])
        self.assertEqual(dupes, [])


if __name__ == "__main__":
    unittest.main()
