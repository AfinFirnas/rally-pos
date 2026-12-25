"""Phase 20 over HTTP and real PostgreSQL: the event leaderboard in pure Rupiah,
one spend total everywhere, and migration 018.

Skipped unless RALLYPOS_TEST_DATABASE_URL names a DISPOSABLE *test* database.
"""

from __future__ import annotations

import unittest
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from app.repositories import standings_repository
from app.repositories.standings_repository import EVENT_RANKED_SQL
from live_db import (
    ACTIVE_EVENT,
    ARCHIVED_EVENT,
    KITSUNE,
    KITSUNE_BOOTH,
    ORGANIZER,
    PIXEL_BOOTH,
    SQL_DIR,
    STARLIGHT_BOOTH,
    TEST_DB_URL,
    LiveDbCase,
)

MIGRATION_017 = SQL_DIR / "migrations" / "017_phase19_ticketless_and_fanmeet.sql"
MIGRATION_018 = SQL_DIR / "migrations" / "018_phase20_all_rupiah_leaderboards.sql"
BOOTHS = (KITSUNE_BOOTH, PIXEL_BOOTH, STARLIGHT_BOOTH)
ENTRY_FIELDS = {
    "participant_id", "event_id", "user_id", "username", "avatar_url",
    "total_spend_idr", "stamps_count", "rank_position", "gap_to_next_rank_idr",
}


class Phase20DbTests(LiveDbCase):
    def entry(self, user_id: str) -> Any:
        pass_id = str(self.participant(user_id)["id"])
        return next(e for e in self.leaderboard() if e["participant_id"] == pass_id)

    def assert_one_total(self, user_id: str, total: int) -> None:
        """My Pass (bootstrap and detail), the leaderboard and the ledger agree."""
        mine, entry = self.my_pass(user_id), self.entry(user_id)
        detail = self.call("GET", f"/api/events/{ACTIVE_EVENT}", user_id)["my_participant"]
        receipts = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", user_id)["transactions"]
        paid = sum(
            tx["actual_amount_idr"]
            for tx in receipts
            if tx["participant_id"] == mine["id"] and tx["status"] == "completed"
        )
        self.assertEqual(
            (mine["total_spend_idr"], mine["actual_spent_idr"], detail["total_spend_idr"], entry["total_spend_idr"], paid),
            (total,) * 5,
        )
        for field in ("rank_position", "gap_to_next_rank_idr", "stamps_count"):
            self.assertEqual((mine[field], detail[field]), (entry[field],) * 2, field)

    # ------------------------------------------------------------------ 1. ranking
    def test_ranked_by_rupiah_with_every_tie_break(self) -> None:
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        # name: (amount per booth, minutes after the start of the first purchase)
        plan = {
            "OneBigBuy": ((9_000_000,), 50),
            "TwoStamps": ((4_000_000, 4_000_000), 40),
            "EarlyBird": ((8_000_000,), 10),
            "LateBird": ((8_000_000,), 20),
            "SmallBuys": ((2_000_000, 2_000_000, 3_999_999), 0),
        }
        people = {}
        for name, (amounts, minute) in plan.items():
            person = people[name] = self.newcomer(name)
            for offset, (amount, booth) in enumerate(zip(amounts, BOOTHS)):
                sold = self.sale(person.qr, amount, booth)
                self.sql(
                    "UPDATE public.transactions SET created_at = %s WHERE id = %s",
                    (start + timedelta(minutes=minute + offset), sold["transaction"]["id"]),
                )
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(MIGRATION_018.read_text(encoding="utf-8"))  # rebuilds the rollup from the edited ledger

        board = self.leaderboard()[: len(plan)]
        self.assertEqual(
            [(e["username"], e["total_spend_idr"], e["gap_to_next_rank_idr"]) for e in board],
            [
                ("OneBigBuy", 9_000_000, None),
                ("TwoStamps", 8_000_000, 1_000_000),  # more stamps: drawing level is enough
                ("EarlyBird", 8_000_000, 1),
                ("LateBird", 8_000_000, 1),
                ("SmallBuys", 7_999_999, 1),
            ],
        )
        for entry in board:
            self.assertEqual(set(entry), ENTRY_FIELDS)

        # The same id order as the index when everything else is equal.
        twins = [self.newcomer(), self.newcomer()]
        for twin in twins:
            sold = self.sale(twin.qr, 7_000_000)
            self.sql("UPDATE public.transactions SET created_at = %s WHERE id = %s", (start, sold["transaction"]["id"]))
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute(MIGRATION_018.read_text(encoding="utf-8"))
        ranks = {twin.id: self.entry(twin.id)["rank_position"] for twin in twins}
        self.assertEqual(sorted(ranks, key=ranks.get), sorted(ranks))  # type: ignore[arg-type]

    def test_sales_claims_revokes_and_voids_move_the_rank(self) -> None:
        leader, fan = self.newcomer("Leader"), self.newcomer("Fan")
        self.sale(leader.qr, 5_000_000)
        first = self.sale(fan.qr, 4_000_000)
        self.assertEqual((self.entry(fan.id)["rank_position"], self.entry(fan.id)["gap_to_next_rank_idr"]), (2, 1_000_001))
        self.assert_one_total(fan.id, 4_000_000)

        # A scanned Claim QR counts as soon as it is claimed.
        walk_up = self.sale(None, 1_000_001)
        self.assertEqual(self.entry(fan.id)["rank_position"], 2)
        claimed = self.claim(walk_up["claim_token"], fan.id)
        self.assertEqual(claimed["participant"]["total_spend_idr"], 5_000_001)
        self.assertEqual((self.entry(fan.id)["rank_position"], self.entry(leader.id)["rank_position"]), (1, 2))
        self.assert_one_total(fan.id, 5_000_001)
        reopened = self.claim(walk_up["claim_token"], fan.id)
        self.assertEqual((reopened["newly_claimed"], reopened["participant"]["total_spend_idr"]), (False, 5_000_001))

        self.call("POST", f"/api/orders/{walk_up['transaction']['id']}/revoke-claim", KITSUNE)
        self.assert_one_total(fan.id, 4_000_000)
        self.assertEqual(self.entry(fan.id)["rank_position"], 2)

        voided = self.void(first["transaction"]["id"])
        self.assertEqual(voided["participant"]["total_spend_idr"], 0)
        self.assert_one_total(fan.id, 0)
        self.assertGreater(self.entry(fan.id)["rank_position"], 2)
        self.assert_rollups_match_the_sales()

    # ------------------------------------------------------------------ 2. one total, never Rp 0
    def test_everybody_who_bought_something_sees_the_same_total_everywhere(self) -> None:
        buyers = self.sql(
            """SELECT ep.user_id::TEXT AS user_id, SUM(tx.actual_amount_idr)::BIGINT AS total
               FROM public.transactions tx JOIN public.event_participants ep ON ep.id = tx.participant_id
               WHERE tx.event_id = %s AND tx.status = 'completed' GROUP BY 1""", (ACTIVE_EVENT,))
        self.assertGreater(len(buyers), 10)
        for buyer in buyers:
            self.assertGreater(buyer["total"], 0)
            self.assert_one_total(buyer["user_id"], buyer["total"])

    def test_the_till_reports_the_real_total_to_the_booth(self) -> None:
        """The pass a booth sees has its private counter masked; the total is not a masked 0."""
        fan = self.newcomer()
        body = {
            "client_tx_id": f"tx-{uuid.uuid4()}", "event_id": ACTIVE_EVENT, "tenant_event_id": KITSUNE_BOOTH,
            "buyer_qr_code": fan.qr, "actual_amount_idr": 60_000, "items": None,
        }
        for _attempt in ("sale", "replay of the same sale"):
            sold = self.call("POST", "/api/pos/checkout", KITSUNE, json=body)
            self.assertEqual((sold["participant"]["total_spend_idr"], sold["participant"]["stamps_count"]), (60_000, 2))
            self.assertEqual(sold["participant"]["actual_spent_idr"], 0)
            self.assertNotIn("points", str(sold))
        found = self.call("GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={fan.qr}", KITSUNE)
        self.assertEqual(found["participant"]["total_spend_idr"], 60_000)

    def test_anonymous_visitors_are_ranked_without_a_name(self) -> None:
        ghost = self.newcomer("GhostOfAkiba", anonymous=True, avatar="data:image/png;base64,R0hPU1Q=")
        self.sale(ghost.qr, 20_000_000)
        response = self.send("GET", f"/api/events/{ACTIVE_EVENT}/leaderboard", None)
        top = response.json()["entries"][0]
        self.assertEqual((top["username"], top["avatar_url"], top["total_spend_idr"]), ("Anonymous", None, 20_000_000))
        for viewer in (None, KITSUNE, self.joined().id):
            for path in (f"/api/events/{ACTIVE_EVENT}/leaderboard", f"/api/events?event_id={ACTIVE_EVENT}"):
                text = self.send("GET", path, viewer).text
                for secret in ("GhostOfAkiba", ghost.id, "R0hPU1Q"):
                    self.assertNotIn(secret, text)

    # ------------------------------------------------------------------ 3. database
    def test_the_leaderboard_reads_its_covering_index(self) -> None:
        with self.request_conn() as conn:
            conn.execute(
                """INSERT INTO public.users (id, email, username, password_hash)
                   SELECT gen_random_uuid(), 'load' || n || '@fans.test', 'Load' || n, 'x'
                   FROM generate_series(1, 4000) n""")
            conn.execute(
                """INSERT INTO public.event_user_standings
                       (event_id, user_id, total_spend_idr, unique_stamps, first_tx_at, last_tx_at)
                   SELECT %s, id, (random() * 50)::INT * 1000, (random() * 8)::INT, NOW(), NOW()
                   FROM public.users WHERE username LIKE 'Load%%'""", (ACTIVE_EVENT,))
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("VACUUM ANALYZE")

        scan = self.plan_scan(EVENT_RANKED_SQL, {"event_id": ACTIVE_EVENT, "limit": 20}, "event_user_standings")
        self.assertEqual((scan["Node Type"], scan["Index Name"]), ("Index Only Scan", "idx_event_standings_rank"))
        self.assertLessEqual(scan["Actual Rows"], 21)  # the Top 20, not 4,000 visitors

        (index,) = self.sql(
            """SELECT i.indisvalid, i.indisready, x.indexdef FROM pg_index i
               JOIN pg_indexes x ON x.indexname = 'idx_event_standings_rank'
               WHERE i.indexrelid = 'public.idx_event_standings_rank'::regclass""")
        self.assertTrue(index["indisvalid"] and index["indisready"])
        self.assertIn(
            "(event_id, total_spend_idr DESC, unique_stamps DESC, first_tx_at, user_id) "
            "INCLUDE (last_tx_at) WHERE (total_spend_idr > 0)",
            index["indexdef"],
        )

    def back_to_017(self) -> None:
        self.sql("DROP TABLE public.event_user_standings")
        self.run_script(MIGRATION_017)
        standings_repository._event_standings_seen = False

    def run_script(self, path: Any) -> list[str]:
        notices: list[str] = []
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.add_notice_handler(lambda notice: notices.append(notice.message_primary))
            conn.execute(path.read_text(encoding="utf-8"))
        return notices

    def test_migration_018_upgrades_an_existing_database(self) -> None:
        fresh = self.shape()
        self.sql("UPDATE public.events SET stamp_bonus_points = 33, max_pointable_spend_per_booth = NULL WHERE id = %s",
                 (ARCHIVED_EVENT,))
        untouched = ("events", "event_participants", "transactions", "stamps", "booth_supporter_standings")
        before = {table: self.sql(f"SELECT * FROM public.{table} ORDER BY 1, 2, 3, 4") for table in untouched}
        self.back_to_017()
        before["booth_supporter_standings"] = self.sql("SELECT * FROM public.booth_supporter_standings ORDER BY 1, 2, 3, 4")
        self.assertNotEqual(self.shape(), fresh)

        for _run in range(2):  # it can run twice, and repairs a damaged rollup
            self.assertIn("Migration 018 verified", self.run_script(MIGRATION_018)[-1])
            self.assertEqual(self.shape(), fresh)
            self.assert_rollups_match_the_sales()
            self.assertEqual(
                {table: self.sql(f"SELECT * FROM public.{table} ORDER BY 1, 2, 3, 4") for table in untouched}, before)
            self.sql("UPDATE public.event_user_standings SET total_spend_idr = 1")

    def test_migration_018_needs_017(self) -> None:
        self.sql("DROP TABLE public.event_user_standings")
        with self.assertRaisesRegex(self.psycopg.errors.RaiseException, "Apply 017"):
            self.run_script(MIGRATION_018)

    def test_selling_goes_on_before_migration_018(self) -> None:
        self.back_to_017()
        fan = self.newcomer()
        sold = self.sale(fan.qr, 50_000)
        self.assertEqual(sold["participant"]["total_spend_idr"], 50_000)
        walk_up = self.sale(None, 30_000)
        self.assertEqual(self.claim(walk_up["claim_token"], fan.id)["participant"]["total_spend_idr"], 80_000)
        self.void(sold["transaction"]["id"])
        mine = self.my_pass(fan.id)
        self.assertEqual((mine["total_spend_idr"], mine["actual_spent_idr"]), (None, 30_000))
        answer = self.call("GET", f"/api/events/{ACTIVE_EVENT}/leaderboard", None, 503)
        self.assertIn("018_phase20", answer["detail"])
        self.settings(supporter_board_visibility="top10")
        self.assertIn(fan.name, [s["display_name"] for s in self.board()["supporters"]])  # fanmeet pages are not affected

        self.run_script(MIGRATION_018)
        self.assert_rollups_match_the_sales()
        self.assert_one_total(fan.id, 30_000)

    def test_the_organizers_settings_have_no_points(self) -> None:
        body = {"name": "Rupiah Fest", "min_stamp_spend_idr": 25_000, "admin_void_pin": "4321", "check_in_mode": "open"}
        event = self.call("POST", "/api/organizer/events", ORGANIZER, 201, json=body)["event"]
        self.assertEqual((event["min_stamp_spend_idr"], event["check_in_mode"]), (25_000, "open"))
        self.assertEqual([key for key in event if "point" in key], [])


if __name__ == "__main__":
    unittest.main()
