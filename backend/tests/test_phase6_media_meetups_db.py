"""Phase 6 media & live meetup integration tests against a real PostgreSQL database.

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
from datetime import timedelta
from pathlib import Path
from typing import Any, Iterator

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_003 = SQL_DIR / "migrations" / "003_phase5_account_privacy.sql"
MIGRATION_004 = SQL_DIR / "migrations" / "004_phase6_media_and_meetups.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"
OTHER_MERCHANT_ID = "20000000-0000-4000-8000-000000000102"
BUYER_ID = "20000000-0000-4000-8000-000000000201"
MERCHANT_TENANT = "31000000-0000-4000-8000-000000000001"

PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
WEBP = "data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=="


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase6MediaMeetupsDbTests(unittest.TestCase):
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

    # ------------------------------------------------------------------ helpers
    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        """One API request, committed on success like psycopg_pool's connection().

        Handlers that read before opening conn.transaction() (e.g. the brand
        ownership check) only get a savepoint, so the outer commit matters.
        """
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
            # No params -> no placeholder parsing (migrations contain literal %).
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

    def patch_me(self, user_id: str, **fields: Any):
        from app.identity.routes.profile import update_me
        from app.schemas import UpdateProfileRequest

        with self.request_conn() as conn:
            return update_me(UpdateProfileRequest(**fields), self.load_user(user_id), conn)

    def leaderboard(self) -> dict[str, Any]:
        from app.routers.leaderboard import get_event_leaderboard

        with self.request_conn() as conn:
            res = get_event_leaderboard(ACTIVE_EVENT, None, conn)
            rows = conn.execute(
                "SELECT id, user_id FROM public.event_participants WHERE event_id = %s", (ACTIVE_EVENT,)
            ).fetchall()
        owners = {str(r["id"]): str(r["user_id"]) for r in rows}
        return {owners[e.participant_id]: e for e in res.entries}

    def post_meetup(self, user_id: str, **fields: Any):
        from app.routers.meetups import create_meetup_message
        from app.schemas import CreateMeetupRequest

        body = {
            "message_type": "looking_for",
            "target_character": "Gojo Satoru",
            "target_location": "Main Stage",
            "target_activity": "Photoshoot",
            **fields,
        }
        with self.request_conn() as conn:
            return create_meetup_message(
                ACTIVE_EVENT, CreateMeetupRequest(**body), self.load_user(user_id), conn
            ).message

    def close(self, meetup_id: str, user_id: str):
        from app.routers.meetups import close_meetup

        with self.request_conn() as conn:
            return close_meetup(ACTIVE_EVENT, meetup_id, self.load_user(user_id), conn)

    def feed(self, status: str = "all"):
        from app.routers.meetups import list_event_meetups

        with self.request_conn() as conn:
            return list_event_meetups(ACTIVE_EVENT, status, self.load_user(BUYER_ID), conn)  # type: ignore[arg-type]

    def assert_http(self, status_code: int, fn: Any, *args: Any, **kwargs: Any) -> Any:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status_code, ctx.exception.detail)
        return ctx.exception

    # ------------------------------------------------------------------ avatar
    def test_avatar_persists_shows_on_leaderboard_and_respects_anonymity(self) -> None:
        res = self.patch_me(BUYER_ID, avatar_url=WEBP)
        assert res.user is not None
        self.assertEqual(res.user.avatar_url, WEBP)
        self.assertEqual(self.load_user(BUYER_ID)["avatar_url"], WEBP)
        self.assertEqual(self.leaderboard()[BUYER_ID].avatar_url, WEBP)

        # Anonymous users lose both handle and photo on the public board.
        self.patch_me(BUYER_ID, anonymous_leaderboard=True)
        entry = self.leaderboard()[BUYER_ID]
        self.assertEqual((entry.username, entry.avatar_url), ("Anonymous", None))
        self.patch_me(BUYER_ID, anonymous_leaderboard=False)

        # Renaming leaves the photo alone; null removes it.
        self.patch_me(BUYER_ID, username="Rizky Photo")
        self.assertEqual(self.load_user(BUYER_ID)["avatar_url"], WEBP)
        removed = self.patch_me(BUYER_ID, avatar_url=None)
        assert removed.user is not None
        self.assertIsNone(removed.user.avatar_url)
        self.assertIsNone(self.leaderboard()[BUYER_ID].avatar_url)
        self.patch_me(BUYER_ID, username="RizkyPratama")

    # -------------------------------------------------------------- item image
    def test_catalog_item_image_create_replace_keep_remove(self) -> None:
        from app.sales.routes.brands import create_menu_item, update_menu_item
        from app.schemas import CreateBoothItemRequest, UpdateBoothItemRequest

        merchant = self.load_user(MERCHANT_ID)
        with self.request_conn() as conn:
            item = create_menu_item(
                MERCHANT_TENANT,
                CreateBoothItemRequest(item_name="Photo Card", price_idr=12000, image_url=PNG),
                merchant,
                conn,
            ).item
        self.assertEqual(item.image_url, PNG)

        def patch(**fields: Any):
            with self.request_conn() as conn:
                return update_menu_item(
                    MERCHANT_TENANT, item.id, UpdateBoothItemRequest(**fields), merchant, conn
                ).item

        self.assertEqual(patch(image_url=WEBP).image_url, WEBP)
        kept = patch(price_idr=13000)
        self.assertEqual((kept.image_url, kept.price_idr), (WEBP, 13000))
        self.assertIsNone(patch(image_url=None).image_url)
        row = self.query_one("SELECT image_url FROM public.tenant_items WHERE id = %s", (item.id,))
        assert row is not None
        self.assertIsNone(row["image_url"])

        # Text-only items keep working.
        with self.request_conn() as conn:
            plain = create_menu_item(
                MERCHANT_TENANT,
                CreateBoothItemRequest(item_name="Plain Sticker", price_idr=5000),
                merchant,
                conn,
            ).item
        self.assertIsNone(plain.image_url)

    # ---------------------------------------------------------- meetup timers
    def test_expired_meetups_are_deleted_and_never_listed(self) -> None:
        from app.routers.meetups import toggle_meetup_interest

        before_active = self.feed().active_count
        msg = self.post_meetup(BUYER_ID, duration_minutes=5)
        row = self.query_one(
            "SELECT created_at, expires_at, closed_at FROM public.event_chat_messages WHERE id = %s",
            (msg.id,),
        )
        assert row is not None
        self.assertEqual(row["expires_at"] - row["created_at"], timedelta(minutes=5))
        self.assertIsNone(row["closed_at"])
        self.assertEqual(self.feed().active_count, before_active + 1)
        self.assertIn(msg.id, [m.id for m in self.feed("active").messages])

        # Fast-forward: the database clock decides what has expired.
        self.run_sql(
            "UPDATE public.event_chat_messages SET expires_at = NOW() - INTERVAL '1 second' WHERE id = %s",
            (msg.id,),
        )
        feed = self.feed()
        self.assertEqual(feed.active_count, before_active)
        self.assertEqual(feed.ended_count, 0)
        self.assertNotIn(msg.id, [m.id for m in feed.messages])
        self.assertEqual(self.feed("ended").messages, [])
        # The fetch deleted the row itself.
        self.assertIsNone(
            self.query_one("SELECT 1 FROM public.event_chat_messages WHERE id = %s", (msg.id,))
        )
        with self.request_conn() as conn:
            self.assert_http(404, toggle_meetup_interest, msg.id, self.load_user(MERCHANT_ID), conn)

        # Touching an expired meetup (interest) deletes it too: 409, then gone.
        other = self.post_meetup(BUYER_ID, duration_minutes=5)
        self.run_sql(
            "UPDATE public.event_chat_messages SET expires_at = NOW() - INTERVAL '1 second' WHERE id = %s",
            (other.id,),
        )
        with self.request_conn() as conn:
            self.assert_http(409, toggle_meetup_interest, other.id, self.load_user(MERCHANT_ID), conn)
        self.assertIsNone(
            self.query_one("SELECT 1 FROM public.event_chat_messages WHERE id = %s", (other.id,))
        )

    def test_periodic_cleanup_deletes_expired_meetups_everywhere(self) -> None:
        from app.meetup_timers import purge_finished_meetups

        expired = self.post_meetup(BUYER_ID, duration_minutes=5)
        live = self.post_meetup(BUYER_ID, duration_minutes=60)
        self.run_sql(
            "UPDATE public.event_chat_messages SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = %s",
            (expired.id,),
        )
        with self.request_conn() as conn:
            with conn.cursor() as cur:
                purged = {str(r["id"]) for r in purge_finished_meetups(cur)}
        self.assertIn(expired.id, purged)
        self.assertNotIn(live.id, purged)
        self.assertIsNotNone(
            self.query_one("SELECT 1 FROM public.event_chat_messages WHERE id = %s", (live.id,))
        )

    def test_default_duration_is_30_minutes_and_announcements_have_no_timer(self) -> None:
        msg = self.post_meetup(BUYER_ID)
        row = self.query_one(
            "SELECT expires_at - created_at AS span FROM public.event_chat_messages WHERE id = %s",
            (msg.id,),
        )
        assert row is not None
        self.assertEqual(row["span"], timedelta(minutes=30))

        ann = self.post_meetup(
            ORGANIZER_ID,
            message_type="admin_announcement",
            announcement_text="Cosplay parade at 14:00",
            is_pinned=True,
            target_character=None,
            target_location=None,
            target_activity=None,
            duration_minutes=15,
        )
        self.assertIsNone(ann.expires_at)
        self.assertEqual(ann.status, "active")

        # The CHECK constraint backs this up at the database level.
        with self.assertRaises(self.psycopg.errors.CheckViolation):
            self.run_sql(
                "UPDATE public.event_chat_messages SET expires_at = NOW() WHERE id = %s", (ann.id,)
            )

    def test_close_authorization(self) -> None:
        msg = self.post_meetup(BUYER_ID, duration_minutes=60)

        # Someone else: 403, nothing changes.
        self.assert_http(403, self.close, msg.id, OTHER_MERCHANT_ID)
        row = self.query_one("SELECT closed_at FROM public.event_chat_messages WHERE id = %s", (msg.id,))
        assert row is not None
        self.assertIsNone(row["closed_at"])

        # Phase 14: the poster closes it and the row is permanently deleted.
        res = self.close(msg.id, BUYER_ID)
        self.assertTrue(res.deleted)
        self.assertEqual(res.message_id, msg.id)
        self.assertIsNone(
            self.query_one("SELECT 1 FROM public.event_chat_messages WHERE id = %s", (msg.id,))
        )
        self.assertNotIn(msg.id, [m.id for m in self.feed().messages])
        self.assertEqual(self.feed("ended").messages, [])
        # Closing again: it is gone.
        self.assert_http(404, self.close, msg.id, BUYER_ID)

        # Organizers may close anyone's meetup.
        other = self.post_meetup(MERCHANT_ID, duration_minutes=15)
        self.assertTrue(self.close(other.id, ORGANIZER_ID).deleted)

        # Official announcements stay protected, even from organizers.
        ann = self.post_meetup(
            ORGANIZER_ID,
            message_type="admin_announcement",
            announcement_text="Lost & found at Info Desk",
            target_character=None,
            target_location=None,
            target_activity=None,
        )
        self.assert_http(403, self.close, ann.id, ORGANIZER_ID)

        # Unknown id / wrong event: 404.
        self.assert_http(404, self.close, "90000000-0000-4000-8000-00000000ffff", BUYER_ID)

    # -------------------------------------------------------------- migration
    def test_migration_004_requires_003(self) -> None:
        self.run_sql("ALTER TABLE public.users DROP COLUMN anonymous_leaderboard")
        try:
            with self.assertRaises(self.psycopg.errors.RaiseException):
                self.run_sql(MIGRATION_004.read_text(encoding="utf-8"))
        finally:
            self.run_sql(MIGRATION_003.read_text(encoding="utf-8"))

    def test_migration_004_is_idempotent_and_upgrades_a_pre_phase6_db(self) -> None:
        from app.sales.routes.brands import create_menu_item
        from app.schemas import CreateBoothItemRequest

        # Simulate a Phase 5 database (migration 003 applied, 004 not yet).
        self.run_sql(
            """
            ALTER TABLE public.event_chat_messages DROP CONSTRAINT chk_chat_timers_only_for_meetups;
            DROP INDEX public.idx_chat_event_open;
            ALTER TABLE public.event_chat_messages DROP COLUMN expires_at, DROP COLUMN closed_at;
            ALTER TABLE public.tenant_items DROP COLUMN image_url;
            ALTER TABLE public.users DROP COLUMN avatar_url;
            """
        )
        try:
            # The API keeps working: reads fall back, timer-less posts still go out.
            self.assertTrue(self.leaderboard())
            self.assertIsNone(self.load_user(BUYER_ID).get("avatar_url"))
            legacy_post = self.post_meetup(BUYER_ID, duration_minutes=15)
            self.assertIsNone(legacy_post.expires_at)
            self.assertIn(legacy_post.id, [m.id for m in self.feed("active").messages])
            with self.request_conn() as conn:
                plain = create_menu_item(
                    MERCHANT_TENANT,
                    CreateBoothItemRequest(item_name="Pre-004 Item", price_idr=1000),
                    self.load_user(MERCHANT_ID),
                    conn,
                ).item
            self.assertIsNone(plain.image_url)
            # Writes that need a new column fail cleanly with a pointer to 004.
            err = self.assert_http(503, self.patch_me, BUYER_ID, avatar_url=PNG)
            self.assertIn("004", str(err.detail))
            # Phase 14: closing deletes, which needs no timer columns.
            doomed = self.post_meetup(BUYER_ID, duration_minutes=15)
            self.assertTrue(self.close(doomed.id, BUYER_ID).deleted)
            self.assertIsNone(
                self.query_one("SELECT 1 FROM public.event_chat_messages WHERE id = %s", (doomed.id,))
            )
        finally:
            migration = MIGRATION_004.read_text(encoding="utf-8")
            self.run_sql(migration)
            self.run_sql(migration)

        with self.request_conn() as conn:
            cols = conn.execute(
                """
                SELECT table_name, column_name, data_type, is_nullable, column_default
                FROM information_schema.columns
                WHERE table_schema = 'public'
                  AND (table_name, column_name) IN (
                      ('users', 'avatar_url'), ('tenant_items', 'image_url'),
                      ('event_chat_messages', 'expires_at'), ('event_chat_messages', 'closed_at')
                  )
                """
            ).fetchall()
            constraint = conn.execute(
                "SELECT 1 FROM pg_constraint WHERE conname = 'chk_chat_timers_only_for_meetups'"
            ).fetchone()
            index = conn.execute("SELECT to_regclass('public.idx_chat_event_open') AS idx").fetchone()
        self.assertEqual(len(cols), 4)
        for col in cols:
            self.assertEqual(col["is_nullable"], "YES", col)
            self.assertIsNone(col["column_default"], col)
        types = {(c["table_name"], c["column_name"]): c["data_type"] for c in cols}
        self.assertEqual(types[("users", "avatar_url")], "text")
        self.assertEqual(types[("event_chat_messages", "expires_at")], "timestamp with time zone")
        self.assertIsNotNone(constraint)
        assert index is not None
        self.assertIsNotNone(index["idx"])

        # Existing rows keep NULL timers (still active) and the new features work.
        self.assertIn(legacy_post.id, [m.id for m in self.feed("active").messages])
        res = self.patch_me(BUYER_ID, avatar_url=PNG)
        assert res.user is not None
        self.assertEqual(res.user.avatar_url, PNG)
        self.patch_me(BUYER_ID, avatar_url=None)
        self.assertIsNotNone(self.post_meetup(BUYER_ID, duration_minutes=5).expires_at)


if __name__ == "__main__":
    unittest.main()
