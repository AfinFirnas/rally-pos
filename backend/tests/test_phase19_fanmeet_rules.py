"""Phase 19 fanmeet board rules: pure functions, no database."""

from __future__ import annotations

import ast
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.domain import fanmeet_rules as rules
from app.domain.fanmeet_rules import Standing, SupporterTier
from app.sales.rules import compute_leaderboard_standing
from app.schemas import UpdateSupporterSettingsRequest
from app.services.fanmeet_service import etag_matches

NOON = datetime(2026, 12, 5, 12, tzinfo=timezone.utc)


def standing(total: int, minutes: int | None = 0, user_id: str = "a") -> Standing:
    return Standing(total, None if minutes is None else NOON + timedelta(minutes=minutes), user_id)


# ------------------------------------------------------------------ order and gaps
def test_board_order_is_total_then_first_purchase_then_user_id() -> None:
    assert rules.is_ahead(standing(200, 9), standing(100, 0))
    assert rules.is_ahead(standing(100, 1), standing(100, 2))
    assert rules.is_ahead(standing(100, 1, "a"), standing(100, 1, "b"))
    assert not rules.is_ahead(standing(100, 1, "b"), standing(100, 1, "a"))


@pytest.mark.parametrize(
    ("mine", "ahead", "gap"),
    [
        (standing(55_000, 0), standing(100_000, 5), 45_000),  # bought first: a tie is enough
        (standing(55_000, 5), standing(100_000, 0), 45_001),  # bought later: one Rupiah more
        (standing(100_000, 5), standing(100_000, 0), 1),
        (standing(100_000, 0, "b"), standing(100_000, 0, "a"), 1),
        (standing(0, None), standing(20_000, 0), 20_001),  # no purchase yet
        (standing(200_000, 9), standing(100_000, 0), 0),  # ahead already
    ],
)
def test_the_gap_is_exactly_enough_to_overtake(mine: Standing, ahead: Standing, gap: int) -> None:
    assert rules.rupiah_to_overtake(mine, ahead) == gap
    if gap:
        later = mine.first_tx_at or NOON + timedelta(days=1)
        assert rules.is_ahead(Standing(mine.total_spend_idr + gap, later, mine.user_id), ahead)
        assert not rules.is_ahead(Standing(mine.total_spend_idr + gap - 1, later, mine.user_id), ahead)


def test_entering_the_public_board() -> None:
    newcomer = standing(0, None)
    assert rules.rupiah_to_enter_board(newcomer, None) == 1  # free places: any purchase
    assert rules.rupiah_to_enter_board(standing(5_000), None) == 0
    assert rules.rupiah_to_enter_board(newcomer, standing(30_000)) == 30_001
    assert rules.rupiah_to_enter_board(standing(10_000, 0), standing(30_000, 3)) == 20_000


# ------------------------------------------------------------------ tiers
@pytest.mark.parametrize(
    ("total", "tier"),
    [(0, None), (49_999, None), (50_000, "Fan"), (149_999, "Fan"), (150_000, "Super Fan"),
     (350_000, "VIP"), (749_999, "VIP"), (750_000, "Top Oshi"), (9_000_000, "Top Oshi")],
)
def test_default_tiers(total: int, tier: str | None) -> None:
    reached = rules.resolve_tier(total, rules.supporter_tiers(None))
    assert (reached.name if reached else None) == tier


def test_custom_tiers_replace_the_defaults() -> None:
    tiers = rules.supporter_tiers([{"name": "Neko", "min_spend_idr": 10}, {"name": "Neko King", "min_spend_idr": 20}])
    assert [rules.resolve_tier(t, tiers) and rules.resolve_tier(t, tiers).name for t in (9, 10, 20)] == [
        None, "Neko", "Neko King"]


@pytest.mark.parametrize("stored", [[], {}, "x", [{"name": "A"}], [{"name": "A", "min_spend_idr": "many"}],
                                    [{"name": "A", "min_spend_idr": 5}, {"name": "B", "min_spend_idr": 5}]])
def test_unusable_stored_tiers_fall_back_to_the_defaults(stored: object) -> None:
    assert rules.supporter_tiers(stored) == rules.DEFAULT_SUPPORTER_TIERS


@pytest.mark.parametrize(
    "tiers",
    [
        [],
        [("A", 0)],
        [("A", -5)],
        [("A", 20), ("B", 10)],
        [("A", 10), ("B", 10)],
        [("Fan", 10), ("fan", 20)],
        [(f"T{n}", n) for n in range(1, 7)],
    ],
)
def test_bad_tiers_are_refused(tiers: list[tuple[str, int]]) -> None:
    with pytest.raises(ValueError):
        rules.check_supporter_tiers(SupporterTier(*t) for t in tiers)
    with pytest.raises(ValidationError):
        UpdateSupporterSettingsRequest.model_validate(
            {"supporter_tiers": [{"name": n, "min_spend_idr": m} for n, m in tiers]}
        )


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"supporter_board_visibility": "top5"},
        {"supporter_board_visibility": None},
        {"fanmeet_goal": {"target_idr": 0, "label": "x"}},
        {"fanmeet_goal": {"target_idr": -1, "label": "x"}},
        {"fanmeet_goal": {"target_idr": 10**12, "label": "x"}},
        {"fanmeet_goal": {"target_idr": 1.5, "label": "x"}},
        {"fanmeet_goal": {"target_idr": "1000", "label": "x"}},
        {"fanmeet_goal": {"target_idr": True, "label": "x"}},
        {"fanmeet_goal": {"target_idr": 1000}},
        {"fanmeet_goal": {"target_idr": 1000, "label": "   "}},
        {"fanmeet_goal": {"target_idr": 1000, "label": "x" * 61}},
        {"fanmeet_goal": {"target_idr": 1000, "label": "x", "raised_idr": 999}},
        {"supporter_tiers": [{"name": "A", "min_spend_idr": "5"}]},
        {"supporter_tiers": [{"name": " ", "min_spend_idr": 5}]},
        {"supporter_tiers": [{"name": "x" * 25, "min_spend_idr": 5}]},
        {"supporter_tiers": [{"name": "A", "min_spend_idr": 5, "color": "red"}]},
        {"supporter_board_visibility": "top3", "tenant_id": "someone-else"},
    ],
)
def test_bad_settings_are_refused(body: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        UpdateSupporterSettingsRequest.model_validate(body)


# ------------------------------------------------------------------ names
def test_anonymous_supporters_lose_name_and_photo() -> None:
    row = {"rank": 4, "username": "Sora", "avatar_url": "data:image/png;base64,AA"}
    hidden = rules.public_identity(**row, is_anonymous=True)
    assert (hidden.display_name, hidden.avatar_url, hidden.is_anonymous) == ("Anonymous Supporter #4", None, True)
    shown = rules.public_identity(**row, is_anonymous=False)
    assert (shown.display_name, shown.avatar_url) == ("Sora", row["avatar_url"])


# ------------------------------------------------------------------ event leaderboard, headers, layering
def test_event_leaderboard_ties_go_to_the_earlier_first_purchase() -> None:
    def entry(user_id: str, points: int, stamps: int, first: datetime | None) -> dict[str, object]:
        return {
            "participant_id": f"p-{user_id}", "event_id": "e", "user_id": user_id, "username": user_id,
            "points": points, "leaderboard_idr": 0, "streak_expires_at": None, "stamps_count": stamps,
            "first_tx_at": first,
        }

    ranked = compute_leaderboard_standing([
        entry("e", 0, 1, None),
        entry("d", 0, 1, NOON),
        entry("c", 100, 1, NOON + timedelta(minutes=5)),
        entry("b", 100, 1, NOON),
        entry("a", 100, 1, NOON),
        entry("z", 100, 2, NOON + timedelta(hours=9)),
    ])
    assert [(r["user_id"], r["rank_position"]) for r in ranked] == [
        ("z", 1), ("a", 2), ("b", 3), ("c", 4), ("d", 5), ("e", 6)]


@pytest.mark.parametrize(
    ("header", "matches"),
    [(None, False), ("", False), ('"abc"', True), ('W/"abc"', True), ('"x", "abc"', True), ("*", True), ('"abd"', False)],
)
def test_if_none_match(header: str | None, matches: bool) -> None:
    assert etag_matches(header, '"abc"') is matches


def test_the_domain_module_stays_pure() -> None:
    tree = ast.parse(Path(rules.__file__).read_text(encoding="utf-8"))
    imported = {
        (node.module or "") if isinstance(node, ast.ImportFrom) else alias.name
        for node in ast.walk(tree)
        if isinstance(node, (ast.Import, ast.ImportFrom))
        for alias in node.names
    }
    assert imported <= {"__future__", "collections.abc", "dataclasses", "datetime", "typing"}
