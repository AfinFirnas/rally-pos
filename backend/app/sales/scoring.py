"""Event leaderboard points: pure functions, no database (Phase 17a).

A visitor scores per booth:

    stamp points   once, on their first purchase there that meets the event's
                   stamp minimum
    spend points   +1 per `spend_point_step` Rupiah, counting at most
                   `max_pointable_spend_per_booth` across all their purchases
                   at that booth

Both are multiplied by the sale's stored `multiplier_applied` (60-minute
streak, cold-booth boost). A Hidden Bounty bonus adds its Rupiah value at the
same step, outside the cap and the multiplier.

Points are always computed from the completed sales. The event leaderboard
stores each visitor's total (event_user_standings); services/standings_service.py
recomputes it in the same transaction as the sale, void, claim, revoke or rule
change that moves it.
frontend/src/features/sales/scoring.ts is the Demo Mode mirror: keep in sync.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

from .rules import min_stamp_spend, parse_timestamp

Row = dict[str, Any]

DEFAULT_STAMP_BONUS_POINTS = 100
DEFAULT_SPEND_POINT_STEP = 2_000
DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH = 100_000


@dataclass(frozen=True)
class ScoringRules:
    min_stamp_spend_idr: int
    stamp_bonus_points: int = DEFAULT_STAMP_BONUS_POINTS
    spend_point_step: int = DEFAULT_SPEND_POINT_STEP
    # None = no cap.
    max_pointable_spend_per_booth: int | None = DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH


def scoring_rules(event: Row) -> ScoringRules:
    """The event's rules. Columns missing before migration 014 mean the defaults;
    a NULL cap is a choice (no cap), not a missing value."""
    cap = event.get("max_pointable_spend_per_booth", DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH)
    return ScoringRules(
        min_stamp_spend_idr=min_stamp_spend(event),
        stamp_bonus_points=int(event.get("stamp_bonus_points", DEFAULT_STAMP_BONUS_POINTS)),
        spend_point_step=int(event.get("spend_point_step", DEFAULT_SPEND_POINT_STEP)),
        max_pointable_spend_per_booth=None if cap is None else int(cap),
    )


def _boosted(points: int, multiplier: Any) -> int:
    """points x multiplier, rounded half up in whole hundredths (no float drift)."""
    return (points * round(float(multiplier) * 100) + 50) // 100


def _score_booth_visits(visits: list[Row], rules: ScoringRules) -> dict[str, int]:
    """Points per transaction id for one visitor's completed sales at one booth."""
    step = rules.spend_point_step
    cap = rules.max_pointable_spend_per_booth

    def spend_points(total_idr: int) -> int:
        return (total_idr if cap is None else min(total_idr, cap)) // step

    points: dict[str, int] = {}
    spent = 0
    stamped = False
    for tx in sorted(visits, key=lambda t: (parse_timestamp(t["created_at"]), str(t["id"]))):
        amount = int(tx["actual_amount_idr"])
        base = spend_points(spent + amount) - spend_points(spent)
        spent += amount
        if not stamped and amount >= rules.min_stamp_spend_idr:
            stamped = True
            base += rules.stamp_bonus_points
        bounty = int(tx.get("hidden_bounty_bonus_idr") or 0) // step
        points[str(tx["id"])] = _boosted(base, tx["multiplier_applied"]) + bounty
    return points


def score_transactions(transactions: Iterable[Row], rules: ScoringRules) -> dict[str, int]:
    """Points per transaction id. Voided sales and unclaimed walk-ups score nothing."""
    visits: dict[tuple[str, str], list[Row]] = defaultdict(list)
    for tx in transactions:
        if tx["status"] == "completed" and tx["participant_id"] is not None:
            visits[(str(tx["participant_id"]), str(tx["tenant_event_id"]))].append(tx)
    points: dict[str, int] = {}
    for rows in visits.values():
        points.update(_score_booth_visits(rows, rules))
    return points


def score_participants(transactions: Iterable[Row], rules: ScoringRules) -> dict[str, int]:
    """Total points per participant id (participants without points are absent)."""
    rows = list(transactions)
    by_transaction = score_transactions(rows, rules)
    totals: dict[str, int] = defaultdict(int)
    for tx in rows:
        points = by_transaction.get(str(tx["id"]))
        if points:
            totals[str(tx["participant_id"])] += points
    return dict(totals)
