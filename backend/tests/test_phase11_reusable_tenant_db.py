"""Phase 11 reusable Tenant profile + per-event booth check-in (real PostgreSQL).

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
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from helpers import fake_request  # noqa: E402

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_007 = SQL_DIR / "migrations" / "007_phase11_reusable_tenant.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"  # claimed TKT-CF20-SLR-01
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
class Phase11ReusableTenantDbTests(unittest.TestCase):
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

        # A second live event with its own booth codes, so one brand can join both.
        cls.second_event = str(uuid.uuid4())
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(
                """
                INSERT INTO public.events (id, name, description, status, admin_void_pin)
                VALUES (%s, 'Phase 11 Test Fest', 'Second live event', 'active', '4321')
                """,
                (cls.second_event,),
            )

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

    def new_user(self) -> str:
        user_id = str(uuid.uuid4())
        suffix = uuid.uuid4().hex[:8]
        self.run_sql(
            "INSERT INTO public.users (id, email, username, password_hash, email_verified_at) VALUES (%s, %s, %s, 'DEMO_HASH_test', NOW())",
            (user_id, f"tenant-{suffix}@test.local", f"Tenant{suffix}"),
        )
        self.run_sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')",
            (user_id,),
        )
        return user_id

    def new_booth_code(self, event_id: str, role: str = "merchant") -> str:
        code = f"TKT-P11-{uuid.uuid4().hex[:8].upper()}"
        self.run_sql(
            "INSERT INTO public.ticket_uids (id, event_id, uid_code, role_type) VALUES (%s, %s, %s, %s)",
            (str(uuid.uuid4()), event_id, code, role),
        )
        return code

    def create_profile(self, user_id: str, **body: Any):
        from app.sales.routes.brands import create_tenant_profile
        from app.schemas import CreateTenantProfileRequest

        with self.request_conn() as conn:
            return create_tenant_profile(
                CreateTenantProfileRequest.model_validate(body), self.load_user(user_id), conn
            )

    def link_booth(self, user_id: str, event_id: str, code: str, booth_number: str, **extra: Any):
        from app.events.routes.check_in import link_booth
        from app.schemas import LinkBoothRequest

        payload = LinkBoothRequest.model_validate({"uid_code": code, "booth_number": booth_number, **extra})
        with self.request_conn() as conn:
            return link_booth(event_id, payload, fake_request(), self.load_user(user_id), conn)

    def assert_http(self, status_code: int, fn, *args: Any, **kwargs: Any) -> str:
        from fastapi import HTTPException

        with self.assertRaises(HTTPException) as ctx:
            fn(*args, **kwargs)
        self.assertEqual(ctx.exception.status_code, status_code, ctx.exception.detail)
        return str(ctx.exception.detail)

    # -------------------------------------------------------------- profile
    def test_create_profile_without_event_or_qris(self) -> None:
        user_id = self.new_user()
        res = self.create_profile(user_id, brand_name="  Tsukimi   Doujin Circle ")

        self.assertEqual(res.tenant.brand_name, "Tsukimi Doujin Circle")
        self.assertEqual(res.tenant.owner_user_id, user_id)
        self.assertIsNone(res.tenant.qris_payload)
        self.assertIsNone(res.tenant.social_handle)
        self.assertIn("merchant", res.user.roles)
        self.assertEqual(res.user.active_view_mode, "merchant")

        booths = self.query_one(
            "SELECT COUNT(*)::INT AS n FROM public.tenant_events WHERE tenant_id = %s", (res.tenant.id,)
        )
        self.assertEqual(booths["n"], 0)
        tickets = self.query_one(
            "SELECT COUNT(*)::INT AS n FROM public.ticket_uids WHERE claimed_by_user_id = %s", (user_id,)
        )
        self.assertEqual(tickets["n"], 0)

    def test_create_profile_with_qris_and_social_handle(self) -> None:
        user_id = self.new_user()
        res = self.create_profile(
            user_id,
            brand_name="Moonlit Press",
            description="Zines and prints",
            qris_payload=f"  {DEMO_STATIC}\n",
            social_handle="  @moonlit.press ",
        )
        self.assertEqual(res.tenant.qris_payload, DEMO_STATIC)
        self.assertEqual(res.tenant.social_handle, "@moonlit.press")
        self.assertEqual(res.tenant.description, "Zines and prints")

    def test_create_profile_rejects_bad_qris_and_duplicate_name(self) -> None:
        user_id = self.new_user()
        tampered = DEMO_STATIC[:-4] + "0000"
        self.assert_http(422, self.create_profile, user_id, brand_name="Bad QR", qris_payload=tampered)
        brands = self.query_one(
            "SELECT COUNT(*)::INT AS n FROM public.tenants WHERE owner_user_id = %s", (user_id,)
        )
        self.assertEqual(brands["n"], 0, "a rejected QRIS must not leave a half-created brand")

        self.create_profile(user_id, brand_name="Same Name")
        self.assert_http(409, self.create_profile, user_id, brand_name="same name")

    def test_create_profile_validates_brand_name(self) -> None:
        from pydantic import ValidationError

        from app.schemas import CreateTenantProfileRequest

        with self.assertRaises(ValidationError):
            CreateTenantProfileRequest.model_validate({"brand_name": " x "})
        with self.assertRaises(ValidationError):
            CreateTenantProfileRequest.model_validate({"brand_name": "Ok Name", "social_handle": "x" * 121})

    # ------------------------------------------------------ booth check-in
    def test_one_brand_joins_two_events_and_shares_menu_and_qris(self) -> None:
        user_id = self.new_user()
        profile = self.create_profile(user_id, brand_name="Twin Fest Circle", qris_payload=DEMO_STATIC)
        brand_id = profile.tenant.id
        self.run_sql(
            "INSERT INTO public.tenant_items (tenant_id, item_name, price_idr) VALUES (%s, 'Acrylic Stand', 45000)",
            (brand_id,),
        )

        code_a = self.new_booth_code(ACTIVE_EVENT)
        code_b = self.new_booth_code(self.second_event)
        first = self.link_booth(user_id, ACTIVE_EVENT, code_a, "p11-01", tenant_id=brand_id)
        second = self.link_booth(user_id, self.second_event, code_b, "E-04")

        self.assertEqual(first.tenant.id, brand_id)
        self.assertEqual(second.tenant.id, brand_id, "second event must reuse the same brand")
        self.assertFalse(first.is_new_brand)
        self.assertFalse(second.is_new_brand)
        self.assertEqual(first.tenant_event.booth_number, "P11-01")
        self.assertEqual(second.tenant_event.booth_number, "E-04")
        self.assertEqual(second.tenant.qris_payload, DEMO_STATIC)
        self.assertNotEqual(first.tenant_event.id, second.tenant_event.id)
        self.assertEqual(first.ticket_uid.claimed_by_user_id, user_id)
        self.assertEqual(second.ticket_uid.claimed_by_user_id, user_id)
        self.assertEqual(second.user.events_count, 2)

        counts = self.query_one(
            """
            SELECT
              (SELECT COUNT(*) FROM public.tenants WHERE owner_user_id = %s)::INT AS brands,
              (SELECT COUNT(*) FROM public.tenant_items WHERE tenant_id = %s)::INT AS items,
              (SELECT COUNT(*) FROM public.tenant_events WHERE tenant_id = %s)::INT AS booths
            """,
            (user_id, brand_id, brand_id),
        )
        self.assertEqual(counts, {"brands": 1, "items": 1, "booths": 2})

        # Re-submitting the same code is idempotent (same booth, no duplicate).
        again = self.link_booth(user_id, ACTIVE_EVENT, code_a, "P11-99")
        self.assertEqual(again.tenant_event.id, first.tenant_event.id)
        self.assertEqual(again.tenant_event.booth_number, "P11-01")

    def test_booth_check_in_error_cases(self) -> None:
        user_id = self.new_user()
        self.create_profile(user_id, brand_name="Error Case Studio")

        # Unknown code
        detail = self.assert_http(404, self.link_booth, user_id, ACTIVE_EVENT, "TKT-NOPE-0000", "Z-01")
        self.assertIn("invalid", detail)
        # Attendee code is not a booth code
        visitor_code = self.new_booth_code(ACTIVE_EVENT, role="buyer")
        self.assert_http(400, self.link_booth, user_id, ACTIVE_EVENT, visitor_code, "Z-01")
        # Code already claimed by another tenant
        self.assert_http(409, self.link_booth, user_id, ACTIVE_EVENT, "TKT-CF20-SLR-01", "Z-01")
        # Booth number already taken at this event (A-01 is seeded)
        fresh = self.new_booth_code(ACTIVE_EVENT)
        self.assert_http(409, self.link_booth, user_id, ACTIVE_EVENT, fresh, "a-01")
        unclaimed = self.query_one(
            "SELECT claimed_by_user_id FROM public.ticket_uids WHERE uid_code = %s", (fresh,)
        )
        self.assertIsNone(unclaimed["claimed_by_user_id"], "failed check-in must not burn the code")

        # Success, then a second unused code for the same event is refused and stays free.
        self.link_booth(user_id, ACTIVE_EVENT, fresh, "Z-01")
        extra = self.new_booth_code(ACTIVE_EVENT)
        detail = self.assert_http(409, self.link_booth, user_id, ACTIVE_EVENT, extra, "Z-02")
        self.assertIn("Z-01", detail)
        still_free = self.query_one(
            "SELECT claimed_by_user_id FROM public.ticket_uids WHERE uid_code = %s", (extra,)
        )
        self.assertIsNone(still_free["claimed_by_user_id"])

    def test_migration_007_is_idempotent(self) -> None:
        sql = MIGRATION_007.read_text(encoding="utf-8")
        self.run_sql(sql)
        self.run_sql(sql)
        row = self.query_one(
            """
            SELECT COUNT(*)::INT AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'tenants' AND column_name = 'social_handle'
            """
        )
        self.assertEqual(row["n"], 1)


if __name__ == "__main__":
    unittest.main()
