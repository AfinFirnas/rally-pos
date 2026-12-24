"""Phase 5 account & privacy integration tests against a real PostgreSQL database.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from helpers import fake_request  # noqa: E402

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_003 = SQL_DIR / "migrations" / "003_phase5_account_privacy.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"
BUYER_ID = "20000000-0000-4000-8000-000000000201"


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase5AccountDbTests(unittest.TestCase):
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

    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row, autocommit=False)
        try:
            yield conn
            conn.rollback()
        finally:
            conn.close()

    def run_sql(self, sql: str) -> None:
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(sql)

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def register(self, email: str, username: str, password: str = "pw123456") -> dict[str, Any]:
        from app.identity.routes.session import register
        from app.schemas import RegisterRequest

        with self.request_conn() as conn:
            res = register(RegisterRequest(email=email, username=username, password=password), fake_request(), conn)
        return self.load_user(res.user.id)

    def patch_me(self, user_id: str, **fields: Any):
        from app.identity.routes.profile import update_me
        from app.schemas import UpdateProfileRequest

        with self.request_conn() as conn:
            return update_me(UpdateProfileRequest(**fields), self.load_user(user_id), conn)

    def leaderboard_names(self) -> dict[str, str]:
        from app.routers.leaderboard import get_event_leaderboard

        with self.request_conn() as conn:
            res = get_event_leaderboard(ACTIVE_EVENT, None, conn)
            conn_rows = conn.execute(
                "SELECT id, user_id FROM public.event_participants WHERE event_id = %s", (ACTIVE_EVENT,)
            ).fetchall()
        owners = {str(r["id"]): str(r["user_id"]) for r in conn_rows}
        # The public board never carries account ids.
        self.assertFalse(set(owners.values()) & {e.user_id for e in res.entries})
        return {owners[e.participant_id]: e.username for e in res.entries}

    # --------------------------------------------------------------- display name
    def test_rename_persists_and_session_user_sees_it(self) -> None:
        user = self.register("rename.me@test.id", "RenameMeT")
        res = self.patch_me(user["id"], username="  Renamed  Handle ")
        assert res.user is not None
        self.assertEqual(res.user.username, "Renamed Handle")
        # get_current_user re-reads the row on every request: same token, new name.
        self.assertEqual(self.load_user(user["id"])["username"], "Renamed Handle")

    def test_rename_to_taken_name_is_409_case_insensitive(self) -> None:
        from fastapi import HTTPException

        user = self.register("taken.check@test.id", "TakenCheckT")
        taken = self.load_user(MERCHANT_ID)["username"]
        with self.assertRaises(HTTPException) as ctx:
            self.patch_me(user["id"], username=taken.upper())
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self.load_user(user["id"])["username"], "TakenCheckT")

    def test_changing_only_the_case_of_your_own_name_is_allowed(self) -> None:
        user = self.register("case.only@test.id", "CaseOnlyT")
        res = self.patch_me(user["id"], username="caseonlyt")
        assert res.user is not None
        self.assertEqual(res.user.username, "caseonlyt")

    # ------------------------------------------------------- leaderboard privacy
    def test_anonymous_toggle_masks_public_leaderboard(self) -> None:
        names = self.leaderboard_names()
        self.assertIn(BUYER_ID, names)
        real_name = names[BUYER_ID]
        self.assertNotEqual(real_name, "Anonymous")

        res = self.patch_me(BUYER_ID, anonymous_leaderboard=True)
        assert res.user is not None
        self.assertTrue(res.user.anonymous_leaderboard)
        self.assertEqual(self.leaderboard_names()[BUYER_ID], "Anonymous")

        self.patch_me(BUYER_ID, anonymous_leaderboard=False)
        self.assertEqual(self.leaderboard_names()[BUYER_ID], real_name)

    def test_new_users_default_to_visible(self) -> None:
        user = self.register("default.visible@test.id", "DefaultVisibleT")
        self.assertIs(user["anonymous_leaderboard"], False)

    # --------------------------------------------------------------- password
    def test_change_password_then_login_with_new_password_only(self) -> None:
        from fastapi import HTTPException

        from app.identity.routes.profile import change_password
        from app.identity.routes.session import login
        from app.schemas import ChangePasswordRequest, LoginRequest

        user = self.register("change.pw@test.id", "ChangePwT", password="old-pass-123")
        with self.request_conn() as conn:
            change_password(
                ChangePasswordRequest(current_password="old-pass-123", new_password="new-pass-456"),
                user,
                conn,
            )

        with self.request_conn() as conn:
            res = login(LoginRequest(email="change.pw@test.id", password="new-pass-456"), fake_request(), conn)
        self.assertEqual(res.user.id, str(user["id"]))
        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            login(LoginRequest(email="change.pw@test.id", password="old-pass-123"), fake_request(), conn)
        self.assertEqual(ctx.exception.status_code, 401)

    def test_password_change_and_logout_end_sessions_in_the_database(self) -> None:
        from datetime import datetime, timedelta, timezone

        from fastapi import HTTPException
        from fastapi.security import HTTPAuthorizationCredentials

        from app.identity import tokens
        from app.identity.routes.profile import change_password
        from app.identity.routes.session import logout
        from app.schemas import ChangePasswordRequest

        user = self.register("sessions@test.id", "SessionsT", password="old-pass-123")
        old = tokens.create_access_token(user, now=datetime.now(timezone.utc) - timedelta(seconds=5))
        with self.request_conn() as conn:
            self.assertEqual(str(tokens.authenticate_token(conn, old)["id"]), str(user["id"]))

        with self.request_conn() as conn:
            res = change_password(
                ChangePasswordRequest(current_password="old-pass-123", new_password="new-pass-456"),
                user,
                conn,
            )
        self.assertTrue(res.other_sessions_signed_out)
        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            tokens.authenticate_token(conn, old)
        self.assertEqual(ctx.exception.status_code, 401)
        with self.request_conn() as conn:
            self.assertEqual(str(tokens.authenticate_token(conn, res.token)["id"]), str(user["id"]))

        # Logout is stored in public.revoked_tokens, not only in this process.
        with self.request_conn() as conn:
            logout(HTTPAuthorizationCredentials(scheme="Bearer", credentials=res.token), conn)
        tokens._REVOKED_JTIS.clear()
        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            tokens.authenticate_token(conn, res.token)
        self.assertEqual(ctx.exception.status_code, 401)

    # -------------------------------------------------------------- migration
    def test_migration_003_is_idempotent_and_upgrades_a_pre_phase5_db(self) -> None:
        # Simulate a Phase 2 database, check the API still serves the leaderboard,
        # then apply the migration twice.
        self.run_sql("ALTER TABLE public.users DROP COLUMN anonymous_leaderboard")
        try:
            names = self.leaderboard_names()
            self.assertNotIn("Anonymous", names.values())
            self.assertIs(self.load_user(BUYER_ID).get("anonymous_leaderboard"), None)
        finally:
            migration = MIGRATION_003.read_text(encoding="utf-8")
            self.run_sql(migration)
            self.run_sql(migration)

        with self.request_conn() as conn:
            col = conn.execute(
                """
                SELECT data_type, is_nullable, column_default
                FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'users'
                  AND column_name = 'anonymous_leaderboard'
                """
            ).fetchone()
        assert col is not None
        self.assertEqual(col["data_type"], "boolean")
        self.assertEqual(col["is_nullable"], "NO")
        self.assertEqual(col["column_default"], "false")
        self.assertIs(self.load_user(BUYER_ID)["anonymous_leaderboard"], False)


if __name__ == "__main__":
    unittest.main()
