"""Phase 20 event leaderboard: ranked by confirmed Rupiah, pure rules (no database)."""

from __future__ import annotations

import inspect
from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from app.sales import rules
from app.sales.rules import calculate_dual_idr_checkout, compute_leaderboard_standing
from app.schemas import EventOut, EventParticipantOut, LeaderboardEntryOut, PosCheckoutResponse

T0 = datetime(2026, 12, 5, 3, 0, tzinfo=timezone.utc)


def visitor(user_id: str, spend: int, stamps: int = 1, minute: int | None = 0) -> dict[str, Any]:
    return {
        "user_id": user_id,
        "total_spend_idr": spend,
        "stamps_count": stamps,
        "first_tx_at": None if minute is None else T0 + timedelta(minutes=minute),
    }


def ranking(*entries: dict[str, Any]) -> list[tuple[str, int, int | None]]:
    return [(e["user_id"], e["rank_position"], e["gap_to_next_rank_idr"]) for e in compute_leaderboard_standing(entries)]


def test_the_bigger_spender_wins_whatever_the_stamps() -> None:
    assert ranking(visitor("explorer", 120_000, stamps=9), visitor("whale", 15_000_000, stamps=1)) == [
        ("whale", 1, None),
        ("explorer", 2, 14_880_000),
    ]


def test_ties_go_to_more_stamps_then_the_earlier_buyer_then_the_lower_id() -> None:
    order = [
        user_id
        for user_id, _rank, _gap in ranking(
            visitor("d", 50_000, stamps=2, minute=5),
            visitor("c", 50_000, stamps=2, minute=1),
            visitor("b", 50_000, stamps=2, minute=1),
            visitor("late-but-stamped", 50_000, stamps=3, minute=50),
            visitor("richer", 50_001, stamps=0, minute=59),
        )
    ]
    assert order == ["richer", "late-but-stamped", "b", "c", "d"]


def test_the_gap_is_the_least_spend_that_passes_the_next_rank() -> None:
    # Whoever wins the tie only has to draw level; everybody else needs Rp 1 more.
    assert ranking(visitor("top", 100_000, stamps=1), visitor("me", 80_000, stamps=5)) == [
        ("top", 1, None), ("me", 2, 20_000)]
    assert ranking(visitor("top", 100_000, stamps=5), visitor("me", 80_000, stamps=1)) == [
        ("top", 1, None), ("me", 2, 20_001)]


@pytest.mark.parametrize("stamps", [1, 5])
def test_spending_the_gap_really_passes_the_next_rank(stamps: int) -> None:
    top, me = visitor("top", 100_000, stamps=3), visitor("me", 80_000, stamps=stamps, minute=9)
    gap = compute_leaderboard_standing([top, me])[1]["gap_to_next_rank_idr"]
    almost = compute_leaderboard_standing([top, {**me, "total_spend_idr": 80_000 + gap - 1}])
    passed = compute_leaderboard_standing([top, {**me, "total_spend_idr": 80_000 + gap}])
    assert (almost[0]["user_id"], passed[0]["user_id"]) == ("top", "me")


def test_visitors_without_a_purchase_come_last() -> None:
    assert ranking(
        visitor("just-joined", 0, stamps=1, minute=None), visitor("buyer", 1_000, stamps=0), visitor("a", 0, 1, None)
    ) == [("buyer", 1, None), ("a", 2, 1_000), ("just-joined", 3, 1)]


def checkout(**changes: Any) -> Any:
    return calculate_dual_idr_checkout(
        **{
            "actual_amount_idr": 5_000,
            "event": {"min_stamp_spend_idr": 20_000},
            "participant": {"actual_spent_idr": 0, "leaderboard_idr": 0},
            "tenant": {"id": "C"},
            "recent_participant_txs": [],
            "now": T0,
            **changes,
        }
    )


def test_a_zero_stamp_minimum_means_any_purchase_unlocks_the_stamp() -> None:
    """0 used to fall back to 20,000 at checkout, unlike void and Demo Mode."""
    assert checkout(event={"min_stamp_spend_idr": 0}).should_unlock_booth_stamp
    assert not checkout(event={"min_stamp_spend_idr": None}).should_unlock_booth_stamp


def test_visiting_three_booths_in_an_hour_no_longer_boosts_a_sale() -> None:
    visits = [
        {"id": booth, "tenant_event_id": booth, "status": "completed", "created_at": T0 - timedelta(minutes=10)}
        for booth in ("A", "B")
    ]
    sale = checkout(actual_amount_idr=40_000, recent_participant_txs=visits)
    assert (sale.multiplier_applied, sale.leaderboard_amount_idr) == (1.0, 40_000)
    assert "streak" not in inspect.getsource(rules).lower()


def test_no_response_speaks_of_points() -> None:
    for model in (LeaderboardEntryOut, EventParticipantOut, EventOut, PosCheckoutResponse):
        assert not [name for name in model.model_fields if "point" in name or "streak" in name], model
    assert {"total_spend_idr", "gap_to_next_rank_idr"} <= LeaderboardEntryOut.model_fields.keys()
    assert {"total_spend_idr", "gap_to_next_rank_idr"} <= EventParticipantOut.model_fields.keys()
