"""Phase 19 over HTTP and real PostgreSQL: ticketless events, the leaderboard
rollups and the public fanmeet page.

Skipped unless RALLYPOS_TEST_DATABASE_URL names a DISPOSABLE database whose
name contains "test": its public schema is dropped and rebuilt.
"""

from __future__ import annotations

import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from typing import Any

from app.repositories import standings_repository
from app.repositories.standings_repository import EVENT_RANKED_SQL, TOP_SUPPORTERS_SQL, Board
from live_db import (
    ACTIVE_EVENT,
    ARCHIVED_EVENT,
    KITSUNE,
    KITSUNE_BOOTH,
    KITSUNE_BRAND,
    ORGANIZER,
    PIXEL_BOOTH,
    PIXEL_NEKO,
    SQL_DIR,
    STARLIGHT_BOOTH,
    TEST_DB_URL,
    VOID_PIN,
    LiveDbCase,
)

MIGRATIONS = [
    SQL_DIR / "migrations" / name
    for name in ("017_phase19_ticketless_and_fanmeet.sql", "018_phase20_all_rupiah_leaderboards.sql")
]

BOARD_FIELDS = {
    "event_id", "event_name", "event_status", "booth_id", "booth_number", "brand_name", "image_url", "scope",
    "visibility", "board_size", "supporter_count", "goal", "tiers", "supporters",
}
SUPPORTER_FIELDS = {"rank", "display_name", "avatar_url", "is_anonymous", "total_spend_idr", "tier"}


class Phase19DbTests(LiveDbCase):
    # ------------------------------------------------------------------ 1. ticketless events
    def test_first_purchase_and_first_claim_join_an_open_event(self) -> None:
        self.settings(supporter_board_visibility="top20")
        buyer, claimer = self.newcomer("WristbandBuyer"), self.newcomer("CashClaimer")
        self.assertIsNone(self.participant(buyer.id))

        looked_up = self.call(
            "GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={buyer.qr.lower()}", KITSUNE
        )
        self.assertEqual(
            (looked_up["participant"], looked_up["username"], looked_up["joins_on_sale"]), (None, buyer.name, True)
        )
        self.assertIsNone(self.participant(buyer.id), "looking somebody up must not join them")

        sold = self.sale(buyer.qr, 500_000)
        self.assertEqual(sold["participant"]["user_id"], buyer.id)
        self.assertEqual(sold["participant"]["total_spend_idr"], 500_000)
        walk_up = self.sale(None, 480_000)
        claimed = self.claim(walk_up["claim_token"], claimer.id)
        self.assertTrue(claimed["joined_event"])
        self.assertIsNotNone(claimed["unlocked_stamp"])

        for person, total in ((buyer, 500_000), (claimer, 480_000)):
            self.assertIn((person.name, total),
                          [(s["display_name"], s["total_spend_idr"]) for s in self.board()["supporters"]])
            entry = next(e for e in self.leaderboard() if e["username"] == person.name)
            self.assertEqual(entry["total_spend_idr"], total)
            self.assertEqual(entry["stamps_count"], 2)  # joined + booth
            self.assertEqual(
                self.sql("SELECT events_count FROM public.users WHERE id = %s", (person.id,))[0]["events_count"], 1)
            self.assertFalse(self.my_pass(person.id)["is_verified_attendee"])
        self.assert_rollups_match_the_sales()

        # The second sale uses the same pass, by either code.
        again = self.sale(buyer.qr, 40_000)
        self.assertEqual(again["participant"]["id"], sold["participant"]["id"])
        by_pass = self.sale(self.participant(buyer.id)["qr_code"], 40_000)
        self.assertEqual(by_pass["participant"]["id"], sold["participant"]["id"])
        self.assertFalse(self.claim(self.sale(None, 30_000)["claim_token"], claimer.id)["joined_event"])
        self.assert_rollups_match_the_sales()

    def test_ticket_required_events_still_need_a_ticket(self) -> None:
        self.set_mode("ticket_required")
        stranger = self.newcomer()
        before = self.sql("SELECT COUNT(*) AS n FROM public.transactions")
        self.assertIn("needs a ticket", self.sale(stranger.qr, 50_000, status=403)["detail"])
        self.assertEqual(self.sql("SELECT COUNT(*) AS n FROM public.transactions"), before)
        self.call("GET", f"/api/events/{ACTIVE_EVENT}/participants/lookup?code={stranger.qr}", KITSUNE, 403)

        walk_up = self.sale(None, 50_000)
        self.assertIn("CHECK_IN_REQUIRED", self.claim(walk_up["claim_token"], stranger.id, 428)["detail"])
        self.assertIsNone(self.participant(stranger.id))

        # The unused receipt still works once they have checked in.
        self.sql(
            "INSERT INTO public.ticket_uids (event_id, uid_code, role_type) VALUES (%s, 'TKT-PHASE19X-BYR', 'buyer')",
            (ACTIVE_EVENT,),
        )
        checked_in = self.call(
            "POST", f"/api/events/{ACTIVE_EVENT}/check-in", stranger.id, json={"uid_code": "TKT-PHASE19X-BYR"})
        self.assertTrue(checked_in["participant"]["is_verified_attendee"])
        self.assertFalse(self.claim(walk_up["claim_token"], stranger.id)["joined_event"])
        self.assertEqual(self.sale(stranger.qr, 25_000)["participant"]["total_spend_idr"], 75_000)
        self.assertTrue(self.my_pass(stranger.id)["is_verified_attendee"])
        # Other visitors do not learn who has a ticket.
        self.set_mode("open")
        others = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", self.joined().id)["participants"]
        self.assertEqual({p["is_verified_attendee"] for p in others}, {None, False})  # False: their own pass

    def test_the_user_qr_is_private_and_unknown_codes_are_refused(self) -> None:
        fan = self.joined()
        self.assertRegex(fan.qr, r"^RP-[0-9A-F]{12}$")
        self.assertEqual(self.call("GET", "/api/auth/me", fan.id)["user"]["user_qr_code"], fan.qr)
        for viewer in (ORGANIZER, KITSUNE, self.joined().id, None):
            for path in (f"/api/events?event_id={ACTIVE_EVENT}", f"/api/events/{ACTIVE_EVENT}"):
                self.assertNotIn(fan.qr, self.send("GET", path, viewer).text)
        self.sale("RP-000000000000", 10_000, status=404)
        self.sale("RP-' OR 1=1 --", 10_000, status=404)

    def test_two_first_purchases_at_once_make_one_pass(self) -> None:
        fan = self.newcomer()
        booths = (KITSUNE_BOOTH, PIXEL_BOOTH, STARLIGHT_BOOTH)
        with ThreadPoolExecutor(len(booths)) as pool:
            sold = list(pool.map(lambda booth: self.sale(fan.qr, 30_000, booth), booths))
        self.assertEqual(len({s["participant"]["id"] for s in sold}), 1)
        self.assertEqual(self.participant(fan.id)["actual_spent_idr"], 90_000)
        self.assert_rollups_match_the_sales()

    def test_a_failed_first_sale_leaves_no_pass(self) -> None:
        fan = self.newcomer()
        (item,) = self.sql(
            """INSERT INTO public.tenant_items (tenant_id, item_name, price_idr, stock_qty)
               VALUES (%s, 'Sold out', 10000, 0) RETURNING id""", (KITSUNE_BRAND,))
        body = {
            "client_tx_id": f"tx-{uuid.uuid4()}", "event_id": ACTIVE_EVENT, "tenant_event_id": KITSUNE_BOOTH,
            "buyer_qr_code": fan.qr, "actual_amount_idr": 10_000,
            "items": [{"tenant_item_id": str(item["id"]), "item_name": "x", "unit_price_idr": 1, "quantity": 1}],
        }
        self.assertGreaterEqual(self.send("POST", "/api/pos/checkout", KITSUNE, json=body).status_code, 400)
        self.assertIsNone(self.participant(fan.id))
        self.assert_rollups_match_the_sales()

    def test_organizers_choose_the_mode(self) -> None:
        def create(**extra: Any) -> str:
            body = {"name": "Mode Fest", "min_stamp_spend_idr": 20_000, "admin_void_pin": "4321", **extra}
            return self.call("POST", "/api/organizer/events", ORGANIZER, 201, json=body)["event"]["check_in_mode"]

        self.assertEqual(create(), "open")
        self.assertEqual(create(check_in_mode="ticket_required"), "ticket_required")
        ticketing = {"enabled": True, "provider_type": "mock"}
        self.assertEqual(create(ticketing_verification=ticketing), "open")
        self.assertEqual(create(ticketing_verification=ticketing, check_in_mode="ticket_required"), "ticket_required")
        self.call("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}", ORGANIZER, 422, json={"check_in_mode": "anyone"})
        self.call("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}", KITSUNE, 403, json={"check_in_mode": "open"})
        # Ticket verification adds a badge. Only the organizer's own choice closes an event.
        self.call("PUT", f"/api/admin/events/{ACTIVE_EVENT}/ticketing-config", ORGANIZER, json=ticketing)
        self.assertEqual(
            self.sql("SELECT check_in_mode FROM public.events WHERE id = %s", (ACTIVE_EVENT,))[0]["check_in_mode"],
            "open")

    # ------------------------------------------------------------------ 2. rollups
    def test_rollups_follow_every_kind_of_change(self) -> None:
        self.assert_rollups_match_the_sales()  # the seed
        fan, other = self.newcomer(), self.newcomer()
        sales = [self.sale(fan.qr, 60_000, booth) for booth in (KITSUNE_BOOTH, PIXEL_BOOTH, STARLIGHT_BOOTH)]
        self.assert_rollups_match_the_sales()

        walk_up = self.sale(None, 70_000)
        self.claim(walk_up["claim_token"], other.id)
        self.assert_rollups_match_the_sales()
        self.call("POST", f"/api/orders/{walk_up['transaction']['id']}/revoke-claim", KITSUNE)
        self.assert_rollups_match_the_sales()
        self.assertEqual(self.sql("SELECT * FROM public.event_user_standings WHERE user_id = %s", (other.id,)), [])

        first_seen = "SELECT first_tx_at FROM public.booth_supporter_standings WHERE user_id = %s AND brand_id = %s"
        second = self.sale(fan.qr, 15_000)
        before = self.sql(first_seen, (fan.id, KITSUNE_BRAND))
        self.void(sales[0]["transaction"]["id"])
        self.assertNotEqual(self.sql(first_seen, (fan.id, KITSUNE_BRAND)), before)  # the first purchase moved
        self.assert_rollups_match_the_sales()
        self.void(sales[0]["transaction"]["id"], status=400)  # a double void changes nothing
        self.assert_rollups_match_the_sales()
        self.void(second["transaction"]["id"])
        self.assertEqual(self.sql(first_seen, (fan.id, KITSUNE_BRAND)), [])
        self.assert_rollups_match_the_sales()

    def test_sales_at_the_same_moment_are_all_counted(self) -> None:
        fans = [self.newcomer() for _ in range(3)]
        jobs = [(fan, booth) for fan in fans for booth in (KITSUNE_BOOTH, PIXEL_BOOTH, STARLIGHT_BOOTH)]
        with ThreadPoolExecutor(len(jobs)) as pool:
            sold = list(pool.map(lambda job: self.sale(job[0].qr, 45_000, job[1]), jobs))
        self.assertEqual(len(sold), len(jobs))
        self.assert_rollups_match_the_sales()

    # ------------------------------------------------------------------ 3. the public page
    def test_visibility_limits_the_public_board(self) -> None:
        for n in range(22):
            self.sale(self.newcomer().qr, 1_000_000 + n * 1_000)
        for visibility, size in (("top3", 3), ("top10", 10), ("top20", 20)):
            self.settings(supporter_board_visibility=visibility)
            board = self.board()
            self.assertEqual((board["visibility"], board["board_size"]), (visibility, size))
            self.assertEqual([s["rank"] for s in board["supporters"]], list(range(1, size + 1)))
            self.assertGreaterEqual(board["supporter_count"], 22)
            totals = [s["total_spend_idr"] for s in board["supporters"]]
            self.assertEqual(totals, sorted(totals, reverse=True))
            self.assertEqual(
                len(self.call("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters/public", KITSUNE)["supporters"]), size)

    def test_a_private_board_says_nothing_but_that(self) -> None:
        self.settings(
            supporter_board_visibility="private",
            fanmeet_goal={"target_idr": 1_234_567, "label": "Secret goal"},
            supporter_tiers=[{"name": "SecretTier", "min_spend_idr": 7_777}],
        )
        fan = self.newcomer("QuietFan")
        first = self.send("GET", self.board_path(), None)
        self.sale(fan.qr, 123_000)
        for scope in ("event", "all_time"):
            response = self.send("GET", self.board_path(scope), None)
            board = response.json()
            self.assertEqual((board["supporters"], board["tiers"]), ([], []))
            self.assertEqual((board["supporter_count"], board["goal"], board["board_size"]), (None, None, 0))
            for secret in ("Secret", "1234567", "7777", "123000", "QuietFan"):
                self.assertNotIn(secret, response.text)
            standing = self.me(fan.id, scope)
            self.assertEqual({v for k, v in standing.items() if k not in ("scope", "visibility", "board_size")}, {None})
        # Not even that somebody just bought something.
        self.assertEqual(self.send("GET", self.board_path(), None).headers["etag"], first.headers["etag"])

    def test_the_public_page_has_exactly_the_agreed_fields(self) -> None:
        self.settings(supporter_board_visibility="top20", fanmeet_goal={"target_idr": 3_000_000, "label": "Pose"})
        ghost = self.newcomer("GhostOfAkiba", anonymous=True, avatar="data:image/png;base64,R0hPU1Q=")
        self.sale(ghost.qr, 5_000_000)
        response = self.send("GET", self.board_path(), None)
        board = response.json()
        self.assertEqual(set(board), BOARD_FIELDS)
        for row in board["supporters"]:
            self.assertEqual(set(row), SUPPORTER_FIELDS)
        top = board["supporters"][0]
        self.assertEqual(
            top, {"rank": 1, "display_name": "Anonymous Supporter #1", "avatar_url": None, "is_anonymous": True,
                  "total_spend_idr": 5_000_000, "tier": "Top Oshi"})
        self.assertEqual(set(board["goal"]), {"label", "target_idr", "raised_idr"})
        (raised,) = self.sql(
            """SELECT SUM(actual_amount_idr)::BIGINT AS total FROM public.transactions
               WHERE tenant_event_id = %s AND status = 'completed' AND participant_id IS NOT NULL""", (KITSUNE_BOOTH,))
        self.assertEqual(board["goal"]["raised_idr"], raised["total"])

        secrets = [r["id"] for r in self.sql("SELECT id::TEXT AS id FROM public.users")]
        secrets += [r["id"] for r in self.sql("SELECT id::TEXT AS id FROM public.event_participants")]
        secrets += [r["item_name"] for r in self.sql("SELECT DISTINCT item_name FROM public.tenant_items")]
        secrets += ["GhostOfAkiba", "R0hPU1Q", "@", "EV-", "RP-", VOID_PIN, KITSUNE_BRAND, "stock", "price", "qris"]
        for secret in secrets:
            self.assertNotIn(secret, response.text)
        # The ghost sees their own standing, and nobody else does.
        self.assertEqual(self.me(ghost.id)["rank"], 1)

    def test_who_may_open_the_page(self) -> None:
        self.assertEqual(self.board()["brand_name"], self.board("all_time")["brand_name"])
        for path in (
            self.board_path(event=ARCHIVED_EVENT),  # this booth is not at that event
            self.board_path(booth=str(uuid.uuid4())),
        ):
            self.call("GET", path, None, 404)
        self.call("GET", self.board_path(booth="not-a-uuid"), None, 422)
        self.call("GET", self.board_path("forever"), None, 422)
        self.call("GET", self.board_path().replace("/fanmeet", "/fanmeet/me"), None, 401)
        self.sql("UPDATE public.events SET status = 'draft' WHERE id = %s", (ACTIVE_EVENT,))
        self.call("GET", self.board_path(), None, 404)
        self.call("GET", self.board_path().replace("/fanmeet", "/fanmeet/me"), KITSUNE, 404)

    def test_etag_answers_304_until_something_on_the_page_changes(self) -> None:
        self.settings(supporter_board_visibility="top3", fanmeet_goal={"target_idr": 3_000_000, "label": "Pose"})
        fan = self.newcomer("EtagFan")
        self.sale(fan.qr, 2_000_000)

        def etag() -> str:
            response = self.send("GET", self.board_path(), None)
            self.assertEqual(response.headers["cache-control"], "public, no-cache")
            return response.headers["etag"]

        known = etag()
        self.assertEqual(etag(), known)
        for header in (known, f"W/{known}", f'"other", {known}'):
            cached = self.send("GET", self.board_path(), None, headers={"If-None-Match": header})
            self.assertEqual((cached.status_code, cached.content, cached.headers["etag"]), (304, b"", known))
        self.assertEqual(self.send("GET", self.board_path(), None, headers={"If-None-Match": '"old"'}).status_code, 200)
        self.assertNotEqual(self.send("GET", self.board_path("all_time"), None).headers["etag"], known)

        def small_sale() -> None:
            self.sale(self.newcomer().qr, 10_000)  # below the Top 3, but the goal and count move

        for change in (
            small_sale,
            lambda: self.settings(fanmeet_goal={"target_idr": 4_000_000, "label": "Pose"}),
            lambda: self.settings(supporter_tiers=[{"name": "Only", "min_spend_idr": 5}]),
            lambda: self.settings(supporter_board_visibility="top10"),
            lambda: self.sql("UPDATE public.users SET username = 'EtagFan2' WHERE id = %s", (fan.id,)),
            lambda: self.sql("UPDATE public.users SET anonymous_leaderboard = TRUE WHERE id = %s", (fan.id,)),
        ):
            before = etag()
            change()
            self.assertNotEqual(etag(), before)

    def test_browsers_may_read_the_etag(self) -> None:
        response = self.send("GET", self.board_path(), None, headers={"Origin": "http://localhost:3000"})
        self.assertIn("ETag", response.headers["access-control-expose-headers"])

    # ------------------------------------------------------------------ 4. your standing
    def test_your_standing_and_what_it_takes_to_move_up(self) -> None:
        self.settings(supporter_board_visibility="top3")
        fans = [self.newcomer() for _ in range(5)]
        for fan, amount in zip(fans, (9_000_000, 8_000_000, 7_000_000, 6_000_000, 6_000_000)):
            self.sale(fan.qr, amount)

        def standing(fan: SimpleNamespace) -> tuple[Any, ...]:
            row = self.me(fan.id)
            return row["rank"], row["total_spend_idr"], row["gap_to_next_rank_idr"], row["gap_to_board_idr"]

        self.assertEqual(standing(fans[0]), (1, 9_000_000, None, 0))
        self.assertEqual(standing(fans[1]), (2, 8_000_000, 1_000_001, 0))
        # Same total: whoever bought first is ahead, one Rupiah overtakes.
        self.assertEqual(standing(fans[3]), (4, 6_000_000, 1_000_001, 1_000_001))
        self.assertEqual(standing(fans[4]), (5, 6_000_000, 1, 1_000_001))
        self.assertEqual(self.me(fans[4].id)["tier"], "Top Oshi")
        outsider = self.newcomer()
        self.assertEqual(standing(outsider), (None, 0, None, 7_000_001))

        # Paying exactly the gap really is enough; one Rupiah less is not.
        self.sale(fans[3].qr, 1_000_000)
        self.assertEqual(standing(fans[3])[0], 4)
        self.sale(fans[3].qr, 1)
        self.assertEqual(standing(fans[3])[0], 3)
        self.assertEqual(standing(fans[2]), (4, 7_000_000, 0 + 1, 1))
        # The board agrees with every single rank.
        ranks = {s["display_name"]: s["rank"] for s in self.board()["supporters"]}
        for fan in fans:
            if fan.name in ranks:
                self.assertEqual(self.me(fan.id)["rank"], ranks[fan.name])

    def test_a_short_board_is_open_to_everybody(self) -> None:
        self.sql("UPDATE public.transactions SET status = 'voided' WHERE tenant_event_id = %s", (KITSUNE_BOOTH,))
        self.sql("DELETE FROM public.booth_supporter_standings WHERE brand_id = %s", (KITSUNE_BRAND,))
        self.settings(supporter_board_visibility="top3")
        board = self.board()
        self.assertEqual((board["supporters"], board["supporter_count"]), ([], 0))
        fan = self.newcomer()
        self.assertEqual(self.me(fan.id)["gap_to_board_idr"], 1)
        self.sale(fan.qr, 5_000)
        self.assertEqual((self.me(fan.id)["rank"], self.me(fan.id)["tier"]), (1, None))

    def test_all_time_adds_up_every_booth_of_the_brand(self) -> None:
        self.settings(supporter_board_visibility="top20")
        event, everything = self.board("event"), self.board("all_time")
        self.assertGreater(everything["supporter_count"], event["supporter_count"])
        fan = self.newcomer("LoyalFan")
        self.sale(fan.qr, 4_000_000)
        self.assertEqual(self.board("all_time")["supporters"][0]["display_name"], "LoyalFan")

    # ------------------------------------------------------------------ 5. seller settings
    def test_goal_and_tier_settings(self) -> None:
        self.sql("UPDATE public.tenants SET supporter_tiers = NULL, fanmeet_goal_target_idr = NULL, fanmeet_goal_label = NULL")
        self.settings(supporter_board_visibility="top10")
        tiers = [{"name": "Kit", "min_spend_idr": 10_000}, {"name": "Nine Tails", "min_spend_idr": 90_000}]
        saved = self.settings(fanmeet_goal={"target_idr": 3_000_000, "label": "  Group   Pose "}, supporter_tiers=tiers)
        self.assertEqual(saved["fanmeet_goal"], {"target_idr": 3_000_000, "label": saved["fanmeet_goal"]["label"]})
        self.assertTrue(saved["fanmeet_goal"]["label"].startswith("Group"))
        self.assertEqual((saved["supporter_tiers"], saved["uses_default_tiers"]), (tiers, False))
        self.assertEqual(saved["supporter_board_visibility"], "top10")

        fan = self.newcomer()
        self.sale(fan.qr, 9_000_000)
        self.assertEqual(self.board()["supporters"][0]["tier"], "Nine Tails")
        seller = self.call("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters?scope=event", KITSUNE)
        self.assertEqual(seller["supporters"][0]["tier"], "Nine Tails")
        self.assertEqual(seller["settings"], saved)

        cleared = self.settings(fanmeet_goal=None, supporter_tiers=None)
        self.assertIsNone(cleared["fanmeet_goal"])
        self.assertTrue(cleared["uses_default_tiers"])
        self.assertEqual([t["name"] for t in cleared["supporter_tiers"]], ["Fan", "Super Fan", "VIP", "Top Oshi"])
        self.assertIsNone(self.board()["goal"])

        self.settings(422, supporter_tiers=[{"name": "A", "min_spend_idr": 9}, {"name": "B", "min_spend_idr": 8}])
        self.settings(422, fanmeet_goal={"target_idr": -1, "label": "x"})
        self.settings(422)
        self.settings(403, user=PIXEL_NEKO, supporter_board_visibility="top3")
        self.settings(403, user=fan.id, supporter_board_visibility="top3")

    # ------------------------------------------------------------------ 6. database
    def test_top_k_and_leaderboard_reads_use_the_covering_indexes(self) -> None:
        with self.request_conn() as conn:
            conn.execute(
                """INSERT INTO public.users (id, email, username, password_hash)
                   SELECT gen_random_uuid(), 'load' || n || '@fans.test', 'Load' || n, 'x'
                   FROM generate_series(1, 4000) n"""
            )
            conn.execute(
                """INSERT INTO public.booth_supporter_standings
                       (scope_type, brand_id, event_id_key, user_id, total_spend_idr, transaction_count, items_count,
                        first_tx_at, last_tx_at)
                   SELECT 'event', %s, %s, id, 1000 + (random() * 1000000)::INT, 1, 1, NOW(), NOW()
                   FROM public.users WHERE username LIKE 'Load%%'""", (KITSUNE_BRAND, ACTIVE_EVENT))
            conn.execute(
                """INSERT INTO public.event_participants (event_id, user_id, qr_code)
                   SELECT %s, id, 'EV-' || upper(substr(md5(id::TEXT), 1, 6))
                   FROM public.users WHERE username LIKE 'Load%%' ON CONFLICT DO NOTHING""", (ACTIVE_EVENT,))
            conn.execute(
                """INSERT INTO public.event_user_standings
                       (event_id, user_id, total_spend_idr, unique_stamps, first_tx_at, last_tx_at)
                   SELECT %s, id, 1000 + (random() * 1000000)::INT, 1, NOW(), NOW()
                   FROM public.users WHERE username LIKE 'Load%%'""", (ACTIVE_EVENT,))
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            conn.execute("VACUUM ANALYZE")

        board = Board(KITSUNE_BRAND, ACTIVE_EVENT)
        top = self.plan_scan(TOP_SUPPORTERS_SQL, {**board.key, "limit": 20}, "booth_supporter_standings")
        self.assertEqual((top["Node Type"], top["Index Name"]), ("Index Only Scan", "idx_booth_standings_rank"))
        self.assertLessEqual(top["Actual Rows"], 21)  # read 20 rows, not 4,000

        ranked = self.plan_scan(EVENT_RANKED_SQL, {"event_id": ACTIVE_EVENT, "limit": 20}, "event_user_standings")
        self.assertEqual((ranked["Node Type"], ranked["Index Name"]), ("Index Only Scan", "idx_event_standings_rank"))
        self.assertLessEqual(ranked["Actual Rows"], 21)

        for index in ("idx_booth_standings_rank", "idx_event_standings_rank"):
            (row,) = self.sql("SELECT indisvalid, indisready FROM pg_index WHERE indexrelid = %s::regclass", (index,))
            self.assertEqual(row, {"indisvalid": True, "indisready": True})

    def undo_migration(self) -> None:
        self.sql(
            """
            DROP TABLE public.booth_supporter_standings, public.event_user_standings;
            ALTER TABLE public.events DROP COLUMN check_in_mode;
            ALTER TABLE public.users DROP COLUMN user_qr_code;
            ALTER TABLE public.tenants
                DROP COLUMN fanmeet_goal_target_idr, DROP COLUMN fanmeet_goal_label, DROP COLUMN supporter_tiers,
                DROP CONSTRAINT chk_tenants_supporter_board_visibility;
            UPDATE public.tenants SET supporter_board_visibility = 'top10' WHERE supporter_board_visibility = 'top20';
            ALTER TABLE public.tenants ADD CONSTRAINT chk_tenants_supporter_board_visibility
                CHECK (supporter_board_visibility IN ('private', 'top3', 'top10'));
            """
        )
        standings_repository._standings_seen = False
        standings_repository._event_standings_seen = False

    def migrate(self) -> None:
        with self.psycopg.connect(TEST_DB_URL, autocommit=True) as conn:
            for migration in MIGRATIONS:
                conn.execute(migration.read_text(encoding="utf-8"))

    def test_the_migration_builds_the_same_schema_and_the_right_rollups(self) -> None:
        fresh = self.shape()
        fan = self.newcomer()
        kept = [self.sale(fan.qr, amount, booth) for amount, booth in
                ((30_000, KITSUNE_BOOTH), (30_000, PIXEL_BOOTH), (130_000, STARLIGHT_BOOTH), (90_000, KITSUNE_BOOTH))]
        self.void(kept[0]["transaction"]["id"])
        self.sale(None, 44_000)  # nobody's yet
        self.sql("INSERT INTO public.event_ticketing_configs (event_id, enabled) VALUES (%s, TRUE)", (ARCHIVED_EVENT,))

        self.undo_migration()
        self.migrate()
        self.assertEqual(self.shape(), fresh)
        self.assert_rollups_match_the_sales()
        modes = {str(r["id"]): r["check_in_mode"] for r in self.sql("SELECT id, check_in_mode FROM public.events")}
        self.assertEqual((modes[ACTIVE_EVENT], modes[ARCHIVED_EVENT]), ("open", "ticket_required"))

        # Upgrading keeps what people chose since and repairs a damaged rollup.
        # (Migration 017 runs again on its own schema only: 018 changes it.)
        self.set_mode("ticket_required")
        self.settings(supporter_board_visibility="top20")
        self.sql("UPDATE public.booth_supporter_standings SET total_spend_idr = 1")
        self.sql("DROP TABLE public.event_user_standings")
        self.migrate()
        self.assertEqual(self.shape(), fresh)
        self.assert_rollups_match_the_sales()
        self.assertEqual(self.board()["visibility"], "top20")
        (row,) = self.sql("SELECT check_in_mode FROM public.events WHERE id = %s", (ACTIVE_EVENT,))
        self.assertEqual(row["check_in_mode"], "ticket_required")

    def test_selling_goes_on_before_the_migration(self) -> None:
        guest = self.joined()
        pass_code = self.participant(guest.id)["qr_code"]
        self.undo_migration()
        self.assertEqual(self.sale(pass_code, 50_000)["participant"]["total_spend_idr"], 70_000)
        walk_up = self.sale(None, 50_000)
        self.void(self.claim(walk_up["claim_token"], guest.id)["transaction"]["id"])
        self.sale("RP-0123456789AB", 50_000, status=404)
        boot = self.call("GET", f"/api/events?event_id={ACTIVE_EVENT}", guest.id)
        self.assertEqual(boot["events"][0]["check_in_mode"], "ticket_required")
        self.assertIsNone(self.my_pass(guest.id)["total_spend_idr"])
        self.settings(supporter_board_visibility="top10")
        for method, path, user, body in (
            ("GET", f"/api/events/{ACTIVE_EVENT}/leaderboard", None, None),
            ("GET", self.board_path(), None, None),
            ("GET", f"/api/booths/{KITSUNE_BOOTH}/supporters?scope=event", KITSUNE, None),
            ("PATCH", f"/api/booths/{KITSUNE_BOOTH}/supporters/settings", KITSUNE, {"supporter_board_visibility": "top20"}),
            ("PATCH", f"/api/booths/{KITSUNE_BOOTH}/supporters/settings", KITSUNE, {"supporter_tiers": None}),
            ("PATCH", f"/api/organizer/events/{ACTIVE_EVENT}", ORGANIZER, {"check_in_mode": "open"}),
        ):
            with self.subTest(path, body=body):
                self.assertIn("017_phase19", self.call(method, path, user, 503, json=body)["detail"])
        self.migrate()
        self.assert_rollups_match_the_sales()


if __name__ == "__main__":
    unittest.main()
