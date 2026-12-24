"""Phase 2 role model integration tests against a real PostgreSQL database.

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m unittest discover -s tests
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

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ARCHIVED_EVENT = "10000000-0000-4000-8000-000000000001"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
MERCHANT_ID = "20000000-0000-4000-8000-000000000101"
BUYER_ID = "20000000-0000-4000-8000-000000000201"


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase2RolesDbTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import psycopg
        from psycopg.rows import dict_row

        cls.psycopg = psycopg
        cls.dict_row = staticmethod(dict_row)
        sql_dir = BACKEND_DIR / "sql"
        with psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("DROP SCHEMA IF EXISTS public CASCADE")
            conn.execute("CREATE SCHEMA public")
            conn.execute((sql_dir / "schema.sql").read_text(encoding="utf-8"))
            conn.execute((sql_dir / "seed.sql").read_text(encoding="utf-8"))

    @contextmanager
    def request_conn(self) -> Iterator[Any]:
        """One pooled-connection equivalent per API request (autocommit off)."""
        conn = self.psycopg.connect(TEST_DB_URL, row_factory=self.dict_row, autocommit=False)
        try:
            yield conn
            conn.rollback()  # the pool discards uncommitted work the same way
        finally:
            conn.close()

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    # ------------------------------------------------------------------ seed
    def test_seed_roles_match_phase1_flags(self) -> None:
        self.assertEqual(self.load_user(ORGANIZER_ID)["roles"], ["buyer", "merchant", "organizer"])
        self.assertEqual(self.load_user(MERCHANT_ID)["roles"], ["buyer", "merchant"])
        self.assertEqual(self.load_user(BUYER_ID)["roles"], ["buyer"])

    def test_legacy_columns_are_gone(self) -> None:
        with self.request_conn() as conn:
            cols = {
                r["column_name"]
                for r in conn.execute(
                    "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'"
                ).fetchall()
            }
        self.assertNotIn("is_merchant", cols)
        self.assertNotIn("is_admin", cols)

    # ------------------------------------------------------- auth endpoints
    def test_register_grants_buyer_only(self) -> None:
        from fastapi import HTTPException

        from app.identity.routes.session import register
        from app.schemas import RegisterRequest
        from app.identity.dependencies import require_booth, require_organizer

        with self.request_conn() as conn:
            res = register(
                RegisterRequest(email="new.buyer@test.id", username="NewBuyerT", password="pw123456"),
                fake_request(),
                conn,
            )
        self.assertEqual(res.user.roles, ["buyer"])
        self.assertFalse(res.user.is_merchant)
        self.assertFalse(res.user.is_admin)

        user = self.load_user(res.user.id)
        with self.assertRaises(HTTPException):
            require_booth(user)
        with self.assertRaises(HTTPException):
            require_organizer(user)

    def test_buyer_cannot_switch_to_merchant_view(self) -> None:
        from fastapi import HTTPException

        from app.identity.routes.profile import switch_view_mode
        from app.schemas import SwitchViewModeRequest

        buyer = self.load_user(BUYER_ID)
        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            switch_view_mode(SwitchViewModeRequest(active_view_mode="merchant"), buyer, conn)
        self.assertEqual(ctx.exception.status_code, 403)

    def test_database_rejects_merchant_view_without_role(self) -> None:
        with self.request_conn() as conn:
            conn.execute(
                "UPDATE public.users SET active_view_mode = 'merchant' WHERE id = %s", (BUYER_ID,)
            )
            with self.assertRaises(self.psycopg.errors.CheckViolation):
                conn.commit()  # deferred constraint trigger fires at COMMIT

    # ------------------------------------------------------------- check-in
    def _register(self, email: str, username: str) -> dict[str, Any]:
        from app.identity.routes.session import register
        from app.schemas import RegisterRequest

        with self.request_conn() as conn:
            res = register(RegisterRequest(email=email, username=username, password="pw123456"), fake_request(), conn)
        return self.load_user(res.user.id)

    def _insert_ticket(self, code: str, role: str, event_id: str = ACTIVE_EVENT) -> None:
        with self.request_conn() as conn:
            conn.execute(
                "INSERT INTO public.ticket_uids (event_id, uid_code, role_type) VALUES (%s, %s, %s)",
                (event_id, code, role),
            )
            conn.commit()

    def _check_in(self, user: dict[str, Any], code: str):
        from app.events.routes.check_in import check_in_event
        from app.schemas import CheckInRequest

        with self.request_conn() as conn:
            return check_in_event(ACTIVE_EVENT, CheckInRequest(uid_code=code), fake_request(), user, conn)

    def test_merchant_ticket_grants_global_merchant_role(self) -> None:
        from app.identity.dependencies import require_booth

        user = self._register("seller.ticket@test.id", "SellerTicketT")
        self._insert_ticket("TKT-TEST-SLR1", "merchant")
        res = self._check_in(user, "TKT-TEST-SLR1")
        self.assertEqual(res.role_type, "merchant")
        assert res.user is not None
        self.assertEqual(res.user.roles, ["buyer", "merchant"])
        self.assertTrue(res.user.is_merchant)
        self.assertEqual(res.user.active_view_mode, "merchant")
        self.assertTrue(require_booth(self.load_user(user["id"])))

    def test_staff_ticket_grants_event_scoped_role_only(self) -> None:
        from app.identity.roles import has_role

        user = self._register("crew.ticket@test.id", "CrewTicketT")
        self._insert_ticket("TKT-TEST-STF1", "staff")
        res = self._check_in(user, "TKT-TEST-STF1")
        assert res.user is not None
        self.assertEqual(res.user.roles, ["buyer"])
        self.assertEqual(
            [r.model_dump() for r in res.user.event_roles],
            [{"event_id": ACTIVE_EVENT, "role": "staff"}],
        )
        reloaded = self.load_user(user["id"])
        self.assertTrue(has_role(reloaded, "staff", ACTIVE_EVENT))
        self.assertFalse(has_role(reloaded, "staff", ARCHIVED_EVENT))

    def test_organizer_ticket_cannot_be_claimed(self) -> None:
        from fastapi import HTTPException

        user = self._register("sneaky@test.id", "SneakyT")
        self._insert_ticket("TKT-TEST-ORG1", "organizer")
        with self.assertRaises(HTTPException) as ctx:
            self._check_in(user, "TKT-TEST-ORG1")
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(self.load_user(user["id"])["roles"], ["buyer"])

    def test_unknown_ticket_role_is_rejected_by_foreign_key(self) -> None:
        with self.assertRaises(self.psycopg.errors.ForeignKeyViolation):
            self._insert_ticket("TKT-TEST-BAD1", "seller")

    # ------------------------------------------------------------ bootstrap
    def test_bootstrap_exposes_roles_and_hides_pin_from_non_organizers(self) -> None:
        from app.events.routes.directory import list_events_bootstrap

        with self.request_conn() as conn:
            as_buyer = list_events_bootstrap(self.load_user(BUYER_ID), conn)
        with self.request_conn() as conn:
            as_organizer = list_events_bootstrap(self.load_user(ORGANIZER_ID), conn)

        roles_by_id = {u.id: u.roles for u in as_organizer.users}
        self.assertEqual(roles_by_id[ORGANIZER_ID], ["buyer", "merchant", "organizer"])
        self.assertIn("merchant", {r for roles in roles_by_id.values() for r in roles})
        # Other people's roles are not a visitor's business.
        self.assertEqual({tuple(u.roles) for u in as_buyer.users}, {("buyer",)})
        self.assertTrue(all(e.admin_void_pin == "" for e in as_buyer.events))
        self.assertTrue(any(e.admin_void_pin for e in as_organizer.events))

    def test_non_organizers_only_see_unclaimed_demo_tickets(self) -> None:
        import dataclasses
        from unittest import mock

        from app.events import visibility
        from app.events.routes.directory import list_events_bootstrap

        self._insert_ticket("TKT-SECRET-BYR", "buyer")

        def codes(user_id: str | None) -> set[str]:
            with self.request_conn() as conn:
                viewer = self.load_user(user_id) if user_id else None
                return {t.uid_code for t in list_events_bootstrap(viewer, conn).ticket_uids}

        with self.request_conn() as conn:
            rows = conn.execute(
                "SELECT uid_code FROM public.ticket_uids WHERE claimed_by_user_id = %s", (BUYER_ID,)
            ).fetchall()
        own = {r["uid_code"] for r in rows}
        # Demo sign-in off (every real deployment): the published demo codes are not advertised.
        demo_off = dataclasses.replace(visibility.settings, demo_login_enabled=False)
        with mock.patch.object(visibility, "settings", demo_off):
            self.assertEqual(codes(BUYER_ID), own)
        demo_on = dataclasses.replace(visibility.settings, demo_login_enabled=True)
        with mock.patch.object(visibility, "settings", demo_on):
            self.assertEqual(codes(None), set())
            demo_codes = codes(BUYER_ID) - own
        self.assertIn("TKT-DEMO-BYR", demo_codes)
        self.assertTrue(all(code.startswith("TKT-DEMO-") for code in demo_codes))
        with self.request_conn() as conn:
            organizer = list_events_bootstrap(self.load_user(ORGANIZER_ID), conn)
        self.assertIn("TKT-SECRET-BYR", {t.uid_code for t in organizer.ticket_uids})

    # ------------------------------------------------ organizer booth exclusion
    def test_organizer_booth_is_never_a_bounty_target(self) -> None:
        from fastapi import HTTPException

        from app.events.routes.bounties import activate_cold_bounty, rotate_hidden_bounties, toggle_hidden_bounty
        from app.schemas import (
            ActivateColdBountyRequest,
            RotateHiddenBountyRequest,
            ToggleHiddenBountyRequest,
        )

        organizer = self.load_user(ORGANIZER_ID)
        self._insert_ticket("TKT-TEST-HQ01", "merchant")
        res = self._check_in(organizer, "TKT-TEST-HQ01")
        assert res.tenant_event is not None
        hq_booth = res.tenant_event.id
        self.assertEqual(res.tenant.brand_name if res.tenant else None, "Event HQ Organizer")

        with self.request_conn() as conn:
            rotated = rotate_hidden_bounties(
                ACTIVE_EVENT, RotateHiddenBountyRequest(count=20), organizer, conn
            )
        by_id = {te.id: te for te in rotated.tenant_events}
        self.assertFalse(by_id[hq_booth].is_hidden_bounty)
        self.assertTrue(
            all(te.is_hidden_bounty for bid, te in by_id.items() if bid != hq_booth),
            "every other booth is eligible when count >= booths",
        )

        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            toggle_hidden_bounty(hq_booth, ToggleHiddenBountyRequest(is_hidden_bounty=True), organizer, conn)
        self.assertEqual(ctx.exception.status_code, 400)

        with self.request_conn() as conn, self.assertRaises(HTTPException) as ctx:
            activate_cold_bounty(
                ACTIVE_EVENT,
                ActivateColdBountyRequest(tenant_event_ids=[hq_booth], multiplier=1.5, duration_minutes=30),
                organizer,
                conn,
            )
        self.assertEqual(ctx.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
