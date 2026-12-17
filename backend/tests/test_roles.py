"""Phase 2 role model unit tests (no database required)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi import HTTPException  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.identity.roles import has_role, is_merchant, is_organizer, sort_roles  # noqa: E402
from app.schemas import UserOut  # noqa: E402
from app.identity.dependencies import require_booth, require_organizer  # noqa: E402

EVENT_A = "10000000-0000-4000-8000-0000000000aa"
EVENT_B = "10000000-0000-4000-8000-0000000000bb"


def _user(roles: list[str], event_roles: list[dict[str, str]] | None = None) -> dict:
    return {
        "id": "20000000-0000-4000-8000-000000000999",
        "email": "role.test@demo.id",
        "username": "RoleTest",
        "password_hash": "secret",
        "roles": roles,
        "event_roles": event_roles or [],
        "active_view_mode": "buyer",
        "lifetime_actual_spent_idr": 0,
        "lifetime_sales_idr": 0,
        "events_count": 0,
        "earned_badges": [],
        "created_at": "2025-05-17T10:00:00Z",
        "updated_at": "2025-05-17T10:00:00Z",
    }


class RoleHelperTests(unittest.TestCase):
    def test_sort_roles_is_stable_and_deduplicated(self) -> None:
        self.assertEqual(
            sort_roles(["organizer", "zeta", "buyer", "merchant", "buyer", "alpha"]),
            ["buyer", "merchant", "organizer", "alpha", "zeta"],
        )

    def test_global_role_covers_every_event(self) -> None:
        user = _user(["buyer", "staff"])
        self.assertTrue(has_role(user, "staff"))
        self.assertTrue(has_role(user, "staff", EVENT_A))

    def test_event_scoped_role_only_applies_to_its_event(self) -> None:
        user = _user(["buyer"], [{"event_id": EVENT_A, "role": "staff"}])
        self.assertTrue(has_role(user, "staff", EVENT_A))
        self.assertFalse(has_role(user, "staff", EVENT_B))
        self.assertFalse(has_role(user, "staff"))

    def test_anonymous_user_has_no_roles(self) -> None:
        self.assertFalse(has_role(None, "buyer"))
        self.assertFalse(is_organizer(None))

    def test_user_without_attached_roles_fails_closed(self) -> None:
        legacy_row = _user([])
        del legacy_row["roles"]
        legacy_row["is_admin"] = True  # a stale Phase 1 flag must never grant access
        with self.assertRaises(RuntimeError):
            is_organizer(legacy_row)


class RoleGuardTests(unittest.TestCase):
    def test_require_organizer(self) -> None:
        organizer = _user(["buyer", "organizer"])
        self.assertIs(require_organizer(organizer), organizer)
        for roles in (["buyer"], ["buyer", "merchant"], ["buyer", "staff"]):
            with self.assertRaises(HTTPException) as ctx:
                require_organizer(_user(roles))
            self.assertEqual(ctx.exception.status_code, 403)

    def test_require_booth_accepts_merchants_and_organizers_only(self) -> None:
        self.assertTrue(require_booth(_user(["buyer", "merchant"])))
        self.assertTrue(require_booth(_user(["buyer", "organizer"])))
        with self.assertRaises(HTTPException) as ctx:
            require_booth(_user(["buyer"]))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_event_scoped_organizer_is_not_a_global_organizer(self) -> None:
        user = _user(["buyer"], [{"event_id": EVENT_A, "role": "organizer"}])
        self.assertFalse(is_organizer(user))
        with self.assertRaises(HTTPException):
            require_organizer(user)


class UserOutTests(unittest.TestCase):
    def test_flags_are_derived_from_roles(self) -> None:
        out = UserOut.model_validate(_user(["buyer", "merchant"]))
        dumped = out.model_dump()
        self.assertEqual(dumped["roles"], ["buyer", "merchant"])
        self.assertTrue(dumped["is_merchant"])
        self.assertFalse(dumped["is_admin"])
        self.assertEqual(dumped["password_hash"], "")

        organizer = UserOut.model_validate(_user(["buyer", "organizer"])).model_dump()
        self.assertTrue(organizer["is_admin"])
        self.assertFalse(organizer["is_merchant"])
        self.assertFalse(is_merchant(_user(["buyer", "organizer"])))

    def test_stale_boolean_columns_are_ignored(self) -> None:
        row = _user(["buyer"])
        row["is_admin"] = True
        row["is_merchant"] = True
        dumped = UserOut.model_validate(row).model_dump()
        self.assertFalse(dumped["is_admin"])
        self.assertFalse(dumped["is_merchant"])

    def test_roles_are_required(self) -> None:
        row = _user([])
        del row["roles"]
        with self.assertRaises(ValidationError):
            UserOut.model_validate(row)

    def test_event_roles_serialize(self) -> None:
        dumped = UserOut.model_validate(
            _user(["buyer"], [{"event_id": EVENT_A, "role": "staff"}])
        ).model_dump()
        self.assertEqual(dumped["event_roles"], [{"event_id": EVENT_A, "role": "staff"}])


if __name__ == "__main__":
    unittest.main()
