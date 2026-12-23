"""Phase 17a event leaderboard points: pure rules (no database)."""

from __future__ import annotations

import sys
import unittest
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.sales.rules import calculate_dual_idr_checkout, compute_leaderboard_standing  # noqa: E402
from app.sales.scoring import (  # noqa: E402
    ScoringRules,
    score_participants,
    score_transactions,
    scoring_rules,
)

T0 = datetime(2026, 12, 5, 3, 0, tzinfo=timezone.utc)
DEFAULT_RULES = ScoringRules(min_stamp_spend_idr=20_000)


def sale(tx_id: str, amount: int, *, booth: str = "A", visitor: str | None = "v1", minute: int = 0, **extra: Any):
    return {
        "id": tx_id,
        "participant_id": visitor,
        "tenant_event_id": booth,
        "actual_amount_idr": amount,
        "multiplier_applied": Decimal("1.00"),
        "hidden_bounty_bonus_idr": 0,
        "status": "completed",
        "created_at": T0 + timedelta(minutes=minute),
        **extra,
    }


class ScoringRuleTests(unittest.TestCase):
    def points(self, txs: list[dict[str, Any]], rules: ScoringRules = DEFAULT_RULES) -> int:
        return score_participants(txs, rules).get("v1", 0)

    def test_one_huge_purchase_is_capped_at_150(self) -> None:
        self.assertEqual(self.points([sale("pc", 15_000_000)]), 150)

    def test_three_small_booths_with_streak_beat_it(self) -> None:
        txs = [
            sale("a", 40_000, booth="A", minute=0),
            sale("b", 40_000, booth="B", minute=10),
            sale("c", 40_000, booth="C", minute=20, multiplier_applied=Decimal("1.25")),
        ]
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"a": 120, "b": 120, "c": 150})
        self.assertGreater(self.points(txs), self.points([sale("pc", 15_000_000)]))

    def test_cap_is_shared_by_every_purchase_at_the_same_booth(self) -> None:
        txs = [sale(str(i), 60_000, minute=i) for i in range(4)]
        # 100 stamp + 30, then the 40,000 left of the cap (+20), then nothing.
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"0": 130, "1": 20, "2": 0, "3": 0})

    def test_small_change_adds_up_across_purchases(self) -> None:
        # 1,500 + 1,500 = one full 2,000 step, reached by the second purchase.
        txs = [sale("a", 1_500, minute=0), sale("b", 1_500, minute=1)]
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"a": 0, "b": 1})

    def test_stamp_bonus_goes_once_to_the_first_qualifying_purchase(self) -> None:
        txs = [sale("late", 30_000, minute=30), sale("small", 10_000, minute=0), sale("first", 20_000, minute=15)]
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"small": 5, "first": 110, "late": 15})

    def test_voided_and_unclaimed_sales_score_nothing(self) -> None:
        txs = [
            sale("void", 50_000, status="voided"),
            sale("walkup", 50_000, visitor=None),
            sale("kept", 20_000, minute=5),
        ]
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"kept": 110})

    def test_voiding_the_stamp_purchase_moves_the_bonus_to_the_next_one(self) -> None:
        txs = [sale("a", 40_000, minute=0), sale("b", 40_000, minute=9)]
        self.assertEqual(self.points(txs), 140)
        txs[0]["status"] = "voided"
        self.assertEqual(score_transactions(txs, DEFAULT_RULES), {"b": 120})

    def test_no_cap_and_custom_rules(self) -> None:
        uncapped = ScoringRules(min_stamp_spend_idr=0, stamp_bonus_points=10, spend_point_step=1_000,
                                max_pointable_spend_per_booth=None)
        self.assertEqual(self.points([sale("a", 15_000_000)], uncapped), 15_010)
        stamps_only = ScoringRules(min_stamp_spend_idr=20_000, max_pointable_spend_per_booth=0)
        self.assertEqual(self.points([sale("a", 15_000_000)], stamps_only), 100)

    def test_hidden_bounty_is_a_flat_bonus_and_halves_round_up(self) -> None:
        # (100 + 5) x 1.5 = 157.5 -> 158, plus 25,000 / 2,000 = 12.
        tx = sale("a", 20_000, multiplier_applied=Decimal("1.50"), hidden_bounty_bonus_idr=25_000)
        rules = ScoringRules(min_stamp_spend_idr=20_000, spend_point_step=2_000, max_pointable_spend_per_booth=10_000)
        self.assertEqual(self.points([tx], rules), 158 + 12)

    def test_visitors_are_scored_independently(self) -> None:
        txs = [sale("a", 20_000, visitor="v1"), sale("b", 20_000, visitor="v2", minute=1)]
        self.assertEqual(score_participants(txs, DEFAULT_RULES), {"v1": 110, "v2": 110})

    def test_rules_default_before_the_migration_but_null_cap_is_kept(self) -> None:
        self.assertEqual(
            scoring_rules({"min_stamp_spend_idr": 25_000}),
            ScoringRules(25_000, 100, 2_000, 100_000),
        )
        row = {"min_stamp_spend_idr": 0, "stamp_bonus_points": 0, "spend_point_step": 500,
               "max_pointable_spend_per_booth": None}
        self.assertEqual(scoring_rules(row), ScoringRules(0, 0, 500, None))


class StandingTests(unittest.TestCase):
    def test_ranks_by_points_not_by_boosted_rupiah(self) -> None:
        def entry(name: str, points: int, idr: int, stamps: int) -> dict[str, Any]:
            return {"participant_id": name, "event_id": "e", "user_id": name, "username": name,
                    "points": points, "leaderboard_idr": idr, "stamps_count": stamps}

        ranked = compute_leaderboard_standing(
            [entry("whale", 150, 15_000_000, 2), entry("zed", 390, 130_000, 4), entry("amy", 390, 130_000, 4),
             entry("few", 390, 999_999, 3)]
        )
        self.assertEqual([e["username"] for e in ranked], ["amy", "zed", "few", "whale"])
        self.assertEqual([e["points"] for e in ranked], [390, 390, 390, 150])


class StampMinimumTests(unittest.TestCase):
    def test_zero_minimum_means_any_purchase_unlocks_the_stamp(self) -> None:
        """0 used to fall back to 20,000 at checkout, unlike void and Demo Mode."""
        def unlocks(minimum: int | None) -> bool:
            return calculate_dual_idr_checkout(
                actual_amount_idr=5_000,
                event={"min_stamp_spend_idr": minimum},
                participant={"actual_spent_idr": 0, "leaderboard_idr": 0, "streak_expires_at": None},
                tenant={"id": "A"},
                recent_participant_txs=[],
                now=T0,
            ).should_unlock_booth_stamp

        self.assertTrue(unlocks(0))
        self.assertFalse(unlocks(None))


if __name__ == "__main__":
    unittest.main()
