"""Phase 24 over HTTP on a real database: bounties behind ENABLE_BOUNTIES and
the organizer's Edit Event with a Void PIN rotation. No migration: every column
was there already."""

from __future__ import annotations

import os
from typing import Any
from unittest import mock

from app import config
from live_db import (
    ACTIVE_EVENT, KITSUNE, KITSUNE_BOOTH, ORGANIZER, PIXEL_BOOTH, VOID_PIN, LiveDbCase, bounties_on,
)

EVENT = f"/api/organizer/events/{ACTIVE_EVENT}"
NEW_PIN = "482913"
BOUNTY_CALLS: tuple[tuple[str, str, Any], ...] = (
    ("POST", f"{EVENT}/cold-bounty", {"tenant_event_ids": [KITSUNE_BOOTH]}),
    ("DELETE", f"{EVENT}/cold-bounty/{KITSUNE_BOOTH}", None),
    ("PATCH", f"/api/organizer/booths/{KITSUNE_BOOTH}/hidden-bounty", {"is_hidden_bounty": True}),
    ("POST", f"{EVENT}/hidden-bounty/rotate", {}),
)


class BountySwitchTests(LiveDbCase):
    def booth_row(self) -> dict[str, Any]:
        return self.sql("SELECT * FROM public.tenant_events WHERE id = %s", (KITSUNE_BOOTH,))[0]

    def booth_seen_by(self, user: str | None) -> dict[str, Any]:
        boot = self.call("GET", "/api/events", user)
        return next(b for b in boot["tenant_events"] if b["id"] == KITSUNE_BOOTH)

    def boost_everything(self) -> None:
        """What a server with bounties on could have left behind."""
        self.sql(
            """UPDATE public.tenant_events
               SET is_cold_bounty = TRUE, cold_bounty_expires_at = NOW() + INTERVAL '1 hour',
                   cold_bounty_multiplier = 2, is_hidden_bounty = TRUE, hidden_bounty_bonus_idr = 25000
               WHERE id = %s""",
            (KITSUNE_BOOTH,),
        )

    def test_the_default_is_off(self) -> None:
        with mock.patch.dict(os.environ):
            for value, expected in (("", False), ("false", False), ("true", True), ("1", True)):
                os.environ["ENABLE_BOUNTIES"] = value
                self.assertIs(config.load_settings().bounties_enabled, expected, value)

    def test_every_bounty_endpoint_is_gone_and_changes_nothing(self) -> None:
        before = self.booth_row()
        for method, path, body in BOUNTY_CALLS:
            with self.subTest(path=path):
                answer = self.call(method, path, ORGANIZER, 404, json=body)
                self.assertEqual(answer["code"], "BOUNTIES_DISABLED")
                # Who is asking still comes first, as on every organizer route.
                self.call(method, path, KITSUNE, 403, json=body)
                self.call(method, path, None, 401, json=body)
        self.assertEqual(self.booth_row(), before)

    def test_a_stored_bounty_is_neither_shown_nor_paid(self) -> None:
        self.boost_everything()
        for user in (ORGANIZER, KITSUNE, self.newcomer().id):
            booth = self.booth_seen_by(user)
            self.assertFalse(booth["is_cold_bounty"] or booth["is_hidden_bounty"])
            self.assertIsNone(booth["cold_bounty_expires_at"])
            self.assertEqual(booth["hidden_bounty_bonus_idr"], 0)

        fan = self.newcomer()
        sold = self.sale(fan.qr, 50_000)
        claimed = self.claim(self.sale(None, 30_000)["claim_token"], fan.id)
        for answer, amount in ((sold, 50_000), (claimed, 30_000)):
            self.assertFalse(answer["hidden_bounty_triggered"])
            self.assertEqual(answer["transaction"]["leaderboard_amount_idr"], amount)
            self.assertEqual(answer["transaction"]["multiplier_applied"], 1)

        self.assertFalse(sold["tenant_event"]["is_cold_bounty"])

        # Only hidden: the row still has it for the day bounties come back.
        row = self.booth_row()
        self.assertTrue(row["is_cold_bounty"] and row["is_hidden_bounty"])
        self.assertEqual(row["hidden_bounty_bonus_idr"], 25_000)

    def test_switched_on_it_works_as_before(self) -> None:
        with bounties_on():
            for method, path, body in BOUNTY_CALLS:
                self.call(method, path, KITSUNE, 403, json=body)
                self.call(method, path, ORGANIZER, json=body)
            self.boost_everything()
            self.assertTrue(self.booth_seen_by(self.newcomer().id)["is_cold_bounty"])
            sold = self.sale(self.newcomer().qr, 50_000)
            self.assertTrue(sold["hidden_bounty_triggered"])
            self.assertEqual(sold["transaction"]["leaderboard_amount_idr"], 125_000)


class EditEventTests(LiveDbCase):
    def edit(self, status: int = 200, user: str | None = ORGANIZER, **changes: Any) -> Any:
        answer = self.call("PATCH", EVENT, user, status, json=changes)
        return answer["event"] if status == 200 else answer

    def row(self) -> dict[str, Any]:
        return self.sql("SELECT * FROM public.events WHERE id = %s", (ACTIVE_EVENT,))[0]

    def stamps(self, user: str) -> int:
        person = self.participant(user)
        return self.sql(
            "SELECT COUNT(*) AS n FROM public.stamps WHERE participant_id = %s AND stamp_type = 'booth'",
            (person["id"],),
        )[0]["n"]

    def void_with(self, pin: str, transaction_id: str, status: int = 200) -> Any:
        return self.call(
            "POST", "/api/pos/reverse", KITSUNE, status,
            json={"transaction_id": transaction_id, "admin_void_pin": pin},
        )

    def test_every_field_is_saved_and_shown(self) -> None:
        event = self.edit(
            title="  KYUUCON Night Market ", description=" New hall. ", venue="JIExpo Hall B",
            start_date="2026-10-03", end_date="2026-10-04", event_time="10:00 - 21:00",
            min_spend_idr=35_000, check_in_mode="ticket_required",
        )
        expected = {
            "name": "KYUUCON Night Market", "description": "New hall.", "venue_location": "JIExpo Hall B",
            "start_date": "2026-10-03", "end_date": "2026-10-04", "event_time": "10:00 - 21:00",
            "min_stamp_spend_idr": 35_000, "check_in_mode": "ticket_required",
        }
        self.assertEqual({key: event[key] for key in expected}, expected)
        seen = next(e for e in self.call("GET", "/api/events", ORGANIZER)["events"] if e["id"] == ACTIVE_EVENT)
        self.assertEqual({key: seen[key] for key in expected}, expected)
        self.assertEqual(event["admin_void_pin"], VOID_PIN)  # not part of this edit

    def test_column_names_work_too_and_the_rest_stays(self) -> None:
        before = self.row()
        self.edit(name="Renamed", min_stamp_spend_idr=0)
        after = self.row()
        changed = {key for key in before if before[key] != after[key]}
        self.assertEqual(changed, {"name", "min_stamp_spend_idr", "updated_at"})

    def test_bad_values_change_nothing(self) -> None:
        before = self.row()
        for changes in (
            {"title": " "}, {"title": "x" * 121}, {"description": "x" * 5_001}, {"venue": "x" * 161},
            {"min_spend_idr": -1}, {"min_spend_idr": 1_000_000_001}, {"min_spend_idr": "20000"},
            {"min_spend_idr": 12.5}, {"min_spend_idr": True},
            {"start_date": "2026-02-30"}, {"start_date": "2026-10-04", "end_date": "2026-10-03"},
            {"check_in_mode": "vip"},
            *({"global_void_pin": pin} for pin in ("123", "1234567", "12a4", "12 34", "-1234", "١٢٣٤")),
        ):
            with self.subTest(changes=changes):
                # One bad field stops the whole edit, also the good ones.
                answer = self.edit(422, **{"title": "Should not be saved", **changes})
                if "global_void_pin" in changes:
                    self.assertNotIn(changes["global_void_pin"], str(answer).replace("4 to 6", ""))
        self.assertEqual(self.row(), before)

    def test_only_organizers(self) -> None:
        before = self.row()
        self.edit(403, KITSUNE, title="Mine now", global_void_pin=NEW_PIN)
        self.edit(403, self.newcomer().id, min_spend_idr=0)
        self.edit(401, None, title="Mine now")
        self.assertEqual(self.row(), before)
        self.call("PATCH", "/api/organizer/events/10000000-0000-4000-8000-0000000000ff", ORGANIZER, 404,
                  json={"title": "Nowhere"})

    def test_a_new_pin_replaces_the_old_one_at_once(self) -> None:
        fan = self.newcomer()
        first, second = (self.sale(fan.qr, amount)["transaction"]["id"] for amount in (25_000, 30_000))
        event = self.edit(global_void_pin=NEW_PIN)
        self.assertEqual((event["admin_void_pin"], event["has_void_pin"]), (NEW_PIN, True))
        self.void_with(VOID_PIN, first, 403)
        self.void_with(NEW_PIN, first)
        for blank in ("", "  ", None):  # blank keeps the PIN
            self.edit(title="Still open", global_void_pin=blank)
        self.void_with(NEW_PIN, second)

    def test_the_pin_is_for_organizers(self) -> None:
        self.edit(global_void_pin=NEW_PIN)
        for user in (KITSUNE, self.newcomer().id, None):
            answer = self.send("GET", "/api/events", user)
            self.assertNotIn(NEW_PIN, answer.text)
            for event in answer.json()["events"]:
                self.assertEqual((event["admin_void_pin"], event["has_void_pin"]), ("", False))

    def test_a_new_minimum_counts_from_now_on(self) -> None:
        early, late = self.newcomer(), self.newcomer()
        self.sale(early.qr, 20_000)
        before = self.sql("SELECT * FROM public.transactions ORDER BY id"), self.sql("SELECT * FROM public.stamps ORDER BY id")
        self.edit(min_spend_idr=50_000)
        after = self.sql("SELECT * FROM public.transactions ORDER BY id"), self.sql("SELECT * FROM public.stamps ORDER BY id")
        self.assertEqual(before, after)
        self.assertIsNone(self.sale(late.qr, 49_999)["unlocked_stamp"])
        self.assertIsNotNone(self.sale(late.qr, 50_000)["unlocked_stamp"])
        self.assertEqual((self.stamps(early.id), self.stamps(late.id)), (1, 1))

    def test_an_unrelated_void_keeps_a_stamp_from_the_old_minimum(self) -> None:
        fan = self.newcomer()
        earning = self.sale(fan.qr, 20_000)["transaction"]["id"]
        self.edit(min_spend_idr=50_000)
        other = self.sale(fan.qr, 10_000)["transaction"]["id"]
        self.assertIsNone(self.void(other)["reversed_stamp_id"])
        self.assertEqual(self.stamps(fan.id), 1)
        # Undoing the sale that earned it still takes it back.
        self.assertIsNotNone(self.void(earning)["reversed_stamp_id"])
        self.assertEqual(self.stamps(fan.id), 0)

    def test_the_same_for_a_claimed_order(self) -> None:
        fan = self.newcomer()
        self.claim(self.sale(None, 20_000)["claim_token"], fan.id)
        self.edit(min_spend_idr=50_000)
        later = self.sale(None, 10_000)
        self.claim(later["claim_token"], fan.id)
        revoked = self.call(
            "POST", f"/api/orders/{later['transaction']['id']}/revoke-claim", ORGANIZER, json={}
        )
        self.assertIsNone(revoked["reversed_stamp_id"])
        self.assertEqual(self.stamps(fan.id), 1)

    def test_with_an_unchanged_minimum_a_void_works_as_before(self) -> None:
        fan = self.newcomer()
        earning = self.sale(fan.qr, 90_000)["transaction"]["id"]
        second = self.sale(fan.qr, 20_000)["transaction"]["id"]
        small = self.sale(fan.qr, 19_999)["transaction"]["id"]
        # 20,000 alone earns the stamp, so losing the larger sale keeps it.
        self.assertIsNone(self.void(earning)["reversed_stamp_id"])
        self.assertIsNotNone(self.void(second)["reversed_stamp_id"])
        self.assertIsNone(self.void(small)["reversed_stamp_id"])
        self.assertEqual(self.stamps(fan.id), 0)
        self.assertIsNotNone(self.sale(fan.qr, 20_000, PIXEL_BOOTH)["unlocked_stamp"])
