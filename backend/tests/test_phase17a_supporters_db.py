"""Phase 17a balanced leaderboard and booth supporter boards (real PostgreSQL).

Skipped unless RALLYPOS_TEST_DATABASE_URL points at a DISPOSABLE database whose
name contains "test". Every run drops and recreates its `public` schema, then
loads sql/schema.sql + sql/seed.sql. Never point it at a database you care about.

    $env:RALLYPOS_TEST_DATABASE_URL = "postgresql://postgres:postgres@localhost:5432/rallypos_test"
    python -m pytest tests -q
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from unittest import mock

from fastapi import HTTPException
from pydantic import ValidationError

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

TEST_DB_URL = os.getenv("RALLYPOS_TEST_DATABASE_URL", "").strip()
SQL_DIR = BACKEND_DIR / "sql"
MIGRATION_014 = SQL_DIR / "migrations" / "014_phase17a_scoring_and_supporters.sql"

ACTIVE_EVENT = "10000000-0000-4000-8000-000000000002"
ARCHIVED_EVENT = "10000000-0000-4000-8000-000000000001"
ORGANIZER_ID = "20000000-0000-4000-8000-000000000001"
KITSUNE_ID = "20000000-0000-4000-8000-000000000101"  # owns booths AA-01 (archived) and A-01
PIXEL_NEKO_ID = "20000000-0000-4000-8000-000000000102"
KITSUNE_BRAND = "31000000-0000-4000-8000-000000000001"
KITSUNE_BOOTH = "30000000-0000-4000-8000-000000000101"  # A-01
PIXEL_BOOTH = "30000000-0000-4000-8000-000000000102"  # A-04
STARLIGHT_BOOTH = "30000000-0000-4000-8000-000000000104"  # B-12
# Seeded Kitsune supporters.
RIZKY = "20000000-0000-4000-8000-000000000201"  # 250,000 here, 225,000 at the archived event
SORA = "20000000-0000-4000-8000-000000000202"  # 320,000 here
NADIA = "20000000-0000-4000-8000-000000000204"  # only 150,000 at the archived event
VOID_PIN = "123456"


def _db_name(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@unittest.skipUnless(
    TEST_DB_URL and "test" in _db_name(TEST_DB_URL).lower(),
    "set RALLYPOS_TEST_DATABASE_URL to a disposable *test* database to run DB tests",
)
class Phase17aDbTests(unittest.TestCase):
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
            # Start from the defaults, not the demo brand's Top 3 and perks.
            conn.execute("UPDATE public.tenants SET supporter_board_visibility = DEFAULT")
            conn.execute("DELETE FROM public.booth_supporter_perks")

        for patcher in (
            mock.patch.object(
                checkout, "settings", dataclasses.replace(checkout.settings, pos_cooldown_seconds=0)
            ),
            mock.patch.object(live_events.hub, "publish", side_effect=lambda *a, **k: None),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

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

    def query_one(self, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any]:
        with self.request_conn() as conn:
            row = conn.execute(sql, params).fetchone()
        assert row is not None
        return row

    def load_user(self, user_id: str) -> dict[str, Any]:
        from app.identity.users_repo import find_by_id

        with self.request_conn() as conn:
            user = find_by_id(conn, user_id)
        assert user is not None
        return user

    def new_visitor(self, name: str, *, anonymous: bool = False, avatar: str | None = None) -> dict[str, str]:
        ids = {"user_id": str(uuid.uuid4()), "id": str(uuid.uuid4()), "qr": f"EV-{uuid.uuid4().hex[:6].upper()}"}
        self.run_sql(
            """INSERT INTO public.users (id, email, username, password_hash, anonymous_leaderboard, avatar_url)
               VALUES (%s, %s, %s, 'DEMO_HASH_test', %s, %s)""",
            (ids["user_id"], f"{name.lower()}@test.local", name, anonymous, avatar),
        )
        self.run_sql(
            "INSERT INTO public.user_role_assignments (user_id, user_type_code) VALUES (%s, 'buyer')",
            (ids["user_id"],),
        )
        self.run_sql(
            "INSERT INTO public.event_participants (id, event_id, user_id, qr_code) VALUES (%s, %s, %s, %s)",
            (ids["id"], ACTIVE_EVENT, ids["user_id"], ids["qr"]),
        )
        return ids

    def buy(self, visitor: dict[str, str] | None, amount: int, booth: str = KITSUNE_BOOTH):
        """One keypad sale through the real checkout route (organizers may run any booth)."""
        from app.sales.routes.pos import pos_checkout
        from app.schemas import PosCheckoutRequest

        payload = PosCheckoutRequest(
            client_tx_id=f"test-{uuid.uuid4()}",
            event_id=ACTIVE_EVENT,
            tenant_event_id=booth,
            buyer_qr_code=visitor["qr"] if visitor else None,
            actual_amount_idr=amount,
            items=None,
        )
        with self.request_conn() as conn:
            return pos_checkout(payload, self.load_user(ORGANIZER_ID), conn, idempotency_key=None)

    def void(self, transaction_id: str):
        from app.sales.routes.pos import pos_reverse
        from app.schemas import PosReverseRequest

        with self.request_conn() as conn:
            return pos_reverse(
                PosReverseRequest(transaction_id=transaction_id, admin_void_pin=VOID_PIN),
                self.load_user(KITSUNE_ID),
                conn,
            )

    def leaderboard(self, event_id: str = ACTIVE_EVENT):
        from app.routers.leaderboard import get_event_leaderboard

        with self.request_conn() as conn:
            return get_event_leaderboard(event_id, None, conn).entries

    def entry(self, visitor: dict[str, str]):
        return next(e for e in self.leaderboard() if e.participant_id == visitor["id"])

    def supporters(self, scope: str = "event", *, booth: str = KITSUNE_BOOTH, user_id: str = KITSUNE_ID):
        from app.sales.routes.supporters import get_booth_supporters

        with self.request_conn() as conn:
            return get_booth_supporters(booth, scope, self.load_user(user_id), conn)  # type: ignore[arg-type]

    def public_board(self, viewer_id: str, booth: str = KITSUNE_BOOTH):
        from app.sales.routes.supporters import get_public_supporters

        with self.request_conn() as conn:
            return get_public_supporters(booth, self.load_user(viewer_id), conn)

    def set_visibility(self, value: str, *, booth: str = KITSUNE_BOOTH, user_id: str = KITSUNE_ID):
        from app.sales.routes.supporters import update_supporter_settings
        from app.schemas import UpdateSupporterSettingsRequest

        payload = UpdateSupporterSettingsRequest.model_validate({"supporter_board_visibility": value})
        with self.request_conn() as conn:
            return update_supporter_settings(booth, payload, self.load_user(user_id), conn)

    def set_perk(self, buyer_id: str, body: dict[str, Any], *, scope: str = "event", user_id: str = KITSUNE_ID):
        from app.sales.routes.supporters import update_supporter_perk
        from app.schemas import UpdateSupporterPerkRequest

        payload = UpdateSupporterPerkRequest.model_validate(body)
        with self.request_conn() as conn:
            return update_supporter_perk(
                KITSUNE_BOOTH, buyer_id, payload, scope, self.load_user(user_id), conn  # type: ignore[arg-type]
            )

    def update_event(self, body: dict[str, Any]):
        from app.events.routes.organizer import update_event
        from app.schemas import UpdateEventRequest

        with self.request_conn() as conn:
            return update_event(
                ACTIVE_EVENT, UpdateEventRequest.model_validate(body), self.load_user(ORGANIZER_ID), conn
            ).event

    @contextmanager
    def assert_http(self, status_code: int) -> Iterator[Any]:
        with self.assertRaises(HTTPException) as ctx:
            yield ctx
        self.assertEqual(ctx.exception.status_code, status_code)

    # ------------------------------------------------------------------ balanced leaderboard
    def test_streak_explorer_beats_a_15_million_single_booth_purchase(self) -> None:
        whale = self.new_visitor("Whale")
        explorer = self.new_visitor("Explorer")

        big = self.buy(whale, 15_000_000)
        self.assertEqual(big.points_awarded, 150)
        self.assertEqual(big.participant.leaderboard_points, 150)

        visits = [self.buy(explorer, 40_000, booth) for booth in (KITSUNE_BOOTH, PIXEL_BOOTH, STARLIGHT_BOOTH)]
        self.assertEqual([v.points_awarded for v in visits], [120, 120, 150])
        self.assertEqual(visits[-1].transaction.multiplier_applied, 1.25)
        self.assertEqual(visits[-1].participant.leaderboard_points, 390)

        whale_entry, explorer_entry = self.entry(whale), self.entry(explorer)
        self.assertEqual((whale_entry.points, explorer_entry.points), (150, 390))
        self.assertLess(explorer_entry.rank_position, whale_entry.rank_position)
        # The old order would have put the big spender first by a factor of 100.
        self.assertGreater(big.participant.leaderboard_idr, visits[-1].participant.leaderboard_idr)
        # Nobody's Rupiah totals are on the public board.
        self.assertEqual((whale_entry.leaderboard_idr, explorer_entry.leaderboard_idr), (0, 0))
        board = self.leaderboard()
        self.assertEqual([e.rank_position for e in board], list(range(1, len(board) + 1)))
        self.assertEqual([e.points for e in board], sorted((e.points for e in board), reverse=True))
        self.assertNotIn("actual_spent_idr", board[0].model_dump())

    def test_void_recalculates_the_leaderboard_and_the_supporter_board(self) -> None:
        fan = self.new_visitor("Fan")
        first = self.buy(fan, 60_000)
        second = self.buy(fan, 60_000)
        # 100 + 30, then the 40,000 left of the cap: +20.
        self.assertEqual((first.points_awarded, second.points_awarded), (130, 20))
        row = next(s for s in self.supporters().supporters if s.user_id == fan["user_id"])
        self.assertEqual((row.total_spend_idr, row.transaction_count, row.items_count), (120_000, 2, 2))

        voided = self.void(first.transaction.id)
        # The second sale now carries the stamp and its full spend points.
        self.assertEqual(voided.participant.leaderboard_points, 130)
        self.assertEqual(self.entry(fan).points, 130)
        row = next(s for s in self.supporters().supporters if s.user_id == fan["user_id"])
        self.assertEqual((row.total_spend_idr, row.transaction_count), (60_000, 1))

        self.void(second.transaction.id)
        self.assertEqual(self.entry(fan).points, 0)
        self.assertNotIn(fan["user_id"], [s.user_id for s in self.supporters().supporters])

    def test_claimed_walk_up_scores_and_joins_the_board_only_once_claimed(self) -> None:
        from app.sales.routes.orders import claim_order
        from app.schemas import ClaimOrderRequest

        fan = self.new_visitor("LateClaimer")
        before = len(self.supporters().supporters)
        sale = self.buy(None, 50_000)
        self.assertEqual(sale.points_awarded, 0)
        self.assertEqual(len(self.supporters().supporters), before)

        with self.request_conn() as conn:
            claimed = claim_order(
                ClaimOrderRequest(claim_token=sale.claim_token), self.load_user(fan["user_id"]), conn
            )
        self.assertEqual((claimed.points_awarded, claimed.participant.leaderboard_points), (125, 125))
        self.assertEqual(self.entry(fan).points, 125)
        self.assertIn(fan["user_id"], [s.user_id for s in self.supporters().supporters])

    def test_organizer_rule_changes_apply_to_existing_sales(self) -> None:
        whale = self.new_visitor("Whale")
        self.buy(whale, 1_000_000)
        self.assertEqual(self.entry(whale).points, 150)

        event = self.update_event({"max_pointable_spend_per_booth": None})
        self.assertIsNone(event.max_pointable_spend_per_booth)
        self.assertEqual(self.entry(whale).points, 600)

        event = self.update_event({"max_pointable_spend_per_booth": 200_000, "stamp_bonus_points": 50})
        self.assertEqual((event.max_pointable_spend_per_booth, event.stamp_bonus_points), (200_000, 50))
        self.assertEqual(self.entry(whale).points, 150)
        # Other edits leave the scoring rules alone.
        event = self.update_event({"meetup_locations": ["Main Stage"]})
        self.assertEqual((event.max_pointable_spend_per_booth, event.stamp_bonus_points), (200_000, 50))
        for bad in ({"spend_point_step": 0}, {"stamp_bonus_points": -1}, {"max_pointable_spend_per_booth": -1}):
            with self.assertRaises(ValidationError):
                self.update_event(bad)

    def test_create_event_stores_custom_scoring_and_defaults(self) -> None:
        from app.events.routes.organizer import create_event
        from app.schemas import CreateEventRequest

        def create(**extra: Any):
            payload = CreateEventRequest.model_validate(
                {"name": "Scoring Fest", "min_stamp_spend_idr": 20_000, "admin_void_pin": "4321", **extra}
            )
            with self.request_conn() as conn:
                return create_event(payload, self.load_user(ORGANIZER_ID), conn).event

        def rules(event: Any) -> tuple[Any, ...]:
            return event.stamp_bonus_points, event.spend_point_step, event.max_pointable_spend_per_booth

        self.assertEqual(rules(create()), (100, 2_000, 100_000))
        self.assertEqual(rules(create(max_pointable_spend_per_booth=None)), (100, 2_000, None))
        self.assertEqual(
            rules(create(stamp_bonus_points=250, spend_point_step=5_000, max_pointable_spend_per_booth=50_000)),
            (250, 5_000, 50_000),
        )

    def test_bootstrap_points_match_the_leaderboard_for_every_viewer(self) -> None:
        from app.events.routes.directory import get_event_detail, list_events_bootstrap

        board = {e.participant_id: (e.points, e.stamps_count) for e in self.leaderboard()}
        for user_id in (RIZKY, KITSUNE_ID, ORGANIZER_ID):
            with self.request_conn() as conn:
                boot = list_events_bootstrap(self.load_user(user_id), conn, ACTIVE_EVENT)
            self.assertEqual({p.id: (p.leaderboard_points, p.stamps_count) for p in boot.participants}, board)
        with self.request_conn() as conn:
            detail = get_event_detail(ACTIVE_EVENT, self.load_user(RIZKY), conn)
        self.assertEqual(detail.my_participant.leaderboard_points, board[detail.my_participant.id][0])

    # ------------------------------------------------------------------ supporter boards
    def test_event_and_all_time_scopes(self) -> None:
        event = self.supporters("event")
        self.assertEqual((event.booth_id, event.event_id, event.visibility), (KITSUNE_BOOTH, ACTIVE_EVENT, "private"))
        spend = {s.user_id: s.total_spend_idr for s in event.supporters}
        self.assertEqual((spend[SORA], spend[RIZKY]), (320_000, 250_000))
        self.assertNotIn(NADIA, spend)
        self.assertEqual(event.supporters[0].user_id, SORA)
        self.assertEqual([s.rank for s in event.supporters], list(range(1, len(event.supporters) + 1)))

        all_time = self.supporters("all_time")
        totals = {s.user_id: s for s in all_time.supporters}
        self.assertEqual(all_time.supporters[0].user_id, RIZKY)
        self.assertEqual((totals[RIZKY].total_spend_idr, totals[RIZKY].transaction_count), (475_000, 2))
        self.assertEqual(totals[NADIA].total_spend_idr, 150_000)
        # Boosted Rupiah (187,500 for Nadia) never counts here.
        db_total = self.query_one(
            """SELECT SUM(tx.actual_amount_idr)::BIGINT AS total FROM public.transactions tx
               JOIN public.tenant_events te ON te.id = tx.tenant_event_id
               WHERE te.tenant_id = %s AND tx.status = 'completed' AND tx.participant_id IS NOT NULL""",
            (KITSUNE_BRAND,),
        )["total"]
        self.assertEqual(sum(s.total_spend_idr for s in all_time.supporters), db_total)

    def test_equal_spend_ranks_the_earlier_buyer_first(self) -> None:
        early, late = self.new_visitor("Early"), self.new_visitor("Late")
        self.buy(early, 5_000_000)
        self.buy(late, 5_000_000)
        top = self.supporters().supporters[:2]
        self.assertEqual([s.user_id for s in top], [early["user_id"], late["user_id"]])
        self.assertEqual([s.rank for s in top], [1, 2])

    def test_anonymous_supporters_are_masked_everywhere(self) -> None:
        secret = self.new_visitor("SecretFan", anonymous=True, avatar="https://cdn.example/secret.png")
        self.buy(secret, 9_000_000)
        self.set_visibility("top3")

        for scope in ("event", "all_time"):
            row = self.supporters(scope).supporters[0]
            # A stand-in id, not the account, and it still addresses their perk.
            self.assertNotEqual(row.user_id, secret["user_id"])
            perk = self.set_perk(row.user_id, {"perk_claimed": True}, scope=scope)
            self.assertEqual((perk.user_id, perk.perk_claimed), (row.user_id, True))
            self.assertTrue(self.supporters(scope).supporters[0].perk_claimed)
            with self.assert_http(404):
                self.set_perk(secret["user_id"], {"perk_claimed": True}, scope=scope)
            self.assertEqual((row.display_name, row.avatar_url, row.is_anonymous), ("Anonymous Supporter #1", None, True))
        organizer_view = self.supporters(user_id=ORGANIZER_ID).supporters[0]
        self.assertEqual(organizer_view.display_name, "Anonymous Supporter #1")

        public = self.public_board(RIZKY)
        self.assertEqual((public.supporters[0].display_name, public.supporters[0].avatar_url),
                         ("Anonymous Supporter #1", None))
        dumped = public.model_dump_json()
        self.assertNotIn("SecretFan", dumped)
        self.assertNotIn(secret["user_id"], dumped)
        # They still find their own row.
        self.assertTrue(self.public_board(secret["user_id"]).supporters[0].is_current_user)

    def test_public_board_follows_the_visibility_setting(self) -> None:
        private = self.public_board(RIZKY)
        self.assertEqual((private.visibility, private.supporters), ("private", []))

        for index in range(6):  # 14 supporters in total: more than 10
            self.buy(self.new_visitor(f"Fan{index}"), 21_000)
        seller_rows = self.supporters().supporters
        self.assertGreater(len(seller_rows), 10)

        for value, size in (("top3", 3), ("top10", 10)):
            self.assertEqual(self.set_visibility(value).supporter_board_visibility, value)
            board = self.public_board(RIZKY)
            self.assertEqual((board.visibility, len(board.supporters)), (value, size))
            self.assertEqual([s.total_spend_idr for s in board.supporters],
                             [s.total_spend_idr for s in seller_rows[:size]])
            self.assertEqual(sum(s.is_current_user for s in board.supporters), int(any(
                s.user_id == RIZKY for s in seller_rows[:size])))

        self.set_visibility("private")
        self.assertEqual(self.public_board(RIZKY).supporters, [])
        with self.assertRaises(ValidationError):
            self.set_visibility("top100")

    def test_public_board_never_exposes_the_menu_or_visitor_details(self) -> None:
        self.set_visibility("top10")
        payload = json.loads(self.public_board(RIZKY).model_dump_json())
        self.assertEqual(set(payload), {"visibility", "supporters"})
        for row in payload["supporters"]:
            self.assertEqual(
                set(row), {"rank", "display_name", "avatar_url", "total_spend_idr", "is_current_user"}
            )
        text = json.dumps(payload)
        for secret in ("Holo Sticker Pack", "Fox Spirit Artbook", "@demo.id", RIZKY, SORA, "EV-"):
            self.assertNotIn(secret, text)

    def test_public_board_needs_no_pass_but_a_booth(self) -> None:
        self.set_visibility("top10")
        outsider = str(uuid.uuid4())
        self.run_sql(
            "INSERT INTO public.users (id, email, username, password_hash) VALUES (%s, 'o@test.local', 'Outsider', 'x')",
            (outsider,),
        )
        self.assertEqual(self.public_board(outsider).supporters, self.public_board(NADIA).supporters)
        with self.assert_http(404):
            self.public_board(RIZKY, booth=str(uuid.uuid4()))
        with self.assert_http(404):
            self.public_board(RIZKY, booth="not-a-uuid")

    def test_only_the_booth_owner_or_an_organizer_manages_the_board(self) -> None:
        self.assertTrue(self.supporters(user_id=ORGANIZER_ID).supporters)
        with self.assert_http(403):
            self.supporters(user_id=PIXEL_NEKO_ID)
        with self.assert_http(403):
            self.set_visibility("top3", user_id=PIXEL_NEKO_ID)
        with self.assert_http(403):
            self.set_perk(SORA, {"perk_claimed": True}, user_id=PIXEL_NEKO_ID)
        with self.assert_http(404):
            self.supporters(booth=str(uuid.uuid4()))

    # ------------------------------------------------------------------ perks
    def test_perk_toggle_and_note(self) -> None:
        def perk(scope: str = "event") -> tuple[bool, str | None]:
            row = next(s for s in self.supporters(scope).supporters if s.user_id == SORA)
            return row.perk_claimed, row.perk_note

        self.assertEqual(perk(), (False, None))
        saved = self.set_perk(SORA, {"perk_claimed": True, "perk_note": "  Signed   cheki "})
        self.assertEqual((saved.perk_claimed, saved.perk_note), (True, "Signed cheki"))
        self.assertIsNotNone(saved.claimed_at)
        self.assertEqual(perk(), (True, "Signed cheki"))
        self.assertEqual(perk("all_time"), (False, None))  # separate boards

        # A note edit keeps the claim and its time; unticking keeps the note.
        renamed = self.set_perk(SORA, {"perk_note": "Shoutout"})
        self.assertEqual((renamed.perk_claimed, renamed.claimed_at), (True, saved.claimed_at))
        cleared = self.set_perk(SORA, {"perk_claimed": False})
        self.assertEqual((cleared.perk_claimed, cleared.perk_note, cleared.claimed_at), (False, "Shoutout", None))
        self.assertEqual(self.set_perk(SORA, {"perk_note": ""}).perk_note, None)

        for _ in range(2):
            self.set_perk(SORA, {"perk_claimed": True}, scope="all_time")
        self.assertEqual(perk("all_time"), (True, None))
        self.assertEqual(perk(), (False, None))
        count = self.query_one("SELECT COUNT(*)::INT AS n FROM public.booth_supporter_perks")["n"]
        self.assertEqual(count, 2)  # one row per board

    def test_perk_needs_a_supporter_and_a_valid_body(self) -> None:
        with self.assert_http(404):
            self.set_perk(NADIA, {"perk_claimed": True})  # never bought at this event
        self.assertTrue(self.set_perk(NADIA, {"perk_claimed": True}, scope="all_time").perk_claimed)
        with self.assert_http(404):
            self.set_perk("not-a-uuid", {"perk_claimed": True})
        for bad in ({}, {"perk_note": "x" * 141}):
            with self.assertRaises(ValidationError):
                self.set_perk(SORA, bad)

    # ------------------------------------------------------------------ migration 014
    def _undo_migration(self) -> None:
        self.run_sql(
            """DROP TABLE public.booth_supporter_perks;
               ALTER TABLE public.tenants DROP COLUMN supporter_board_visibility;
               ALTER TABLE public.events DROP COLUMN stamp_bonus_points, DROP COLUMN spend_point_step,
                   DROP COLUMN max_pointable_spend_per_booth;"""
        )

    def test_api_keeps_serving_before_the_migration(self) -> None:
        from app.events.routes.directory import list_events_bootstrap

        expected = [(e.user_id, e.points) for e in self.leaderboard()]
        self._undo_migration()
        self.assertEqual([(e.user_id, e.points) for e in self.leaderboard()], expected)
        with self.request_conn() as conn:
            boot = list_events_bootstrap(self.load_user(RIZKY), conn, ACTIVE_EVENT)
        self.assertEqual(boot.events[0].max_pointable_spend_per_booth, 100_000)
        self.assertEqual({t.supporter_board_visibility for t in boot.tenants}, {"private"})
        self.assertEqual(self.public_board(RIZKY).supporters, [])
        self.assertEqual(self.buy(self.new_visitor("Early"), 40_000).points_awarded, 120)

        for call in (
            self.supporters,
            lambda: self.set_visibility("top3"),
            lambda: self.set_perk(SORA, {"perk_claimed": True}),
            lambda: self.update_event({"stamp_bonus_points": 50}),
        ):
            with self.assert_http(503) as ctx:
                call()
            self.assertIn("014_phase17a_scoring_and_supporters.sql", ctx.exception.detail)

    def test_migration_upgrades_an_old_database_and_can_run_twice(self) -> None:
        def shape() -> list[dict[str, Any]]:
            with self.request_conn() as conn:
                return conn.execute(
                    """SELECT table_name, column_name, data_type, column_default, is_nullable
                       FROM information_schema.columns
                       WHERE table_schema = 'public' AND (table_name = 'booth_supporter_perks' OR column_name IN
                           ('stamp_bonus_points', 'spend_point_step', 'max_pointable_spend_per_booth',
                            'supporter_board_visibility'))
                       ORDER BY table_name, column_name"""
                ).fetchall()

        fresh = shape()
        self._undo_migration()
        sql = MIGRATION_014.read_text(encoding="utf-8")
        self.run_sql(sql)
        self.assertEqual(shape(), fresh)
        self.set_perk(SORA, {"perk_claimed": True})
        self.set_visibility("top10")
        self.run_sql(sql)
        self.assertEqual(shape(), fresh)
        self.assertTrue(next(s for s in self.supporters().supporters if s.user_id == SORA).perk_claimed)
        self.assertEqual(self.supporters().visibility, "top10")
        for statement in (
            "UPDATE public.events SET spend_point_step = 0",
            "UPDATE public.tenants SET supporter_board_visibility = 'everyone'",
        ):
            with self.assertRaises(self.psycopg.errors.CheckViolation):
                self.run_sql(statement)


if __name__ == "__main__":
    unittest.main()
