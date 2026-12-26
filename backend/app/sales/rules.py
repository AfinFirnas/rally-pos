"""Dual-IDR ledger rules: pure functions, no database.

Checkout credit (Gold cold-booth multiplier, Hidden Bounty), terminal
anti-fraud flags and cooldown, void reversal and leaderboard standing. Routes
and services load the rows; these functions decide.

The credit (`leaderboard_amount_idr`) is booked next to the exact amount in the
ledger. Leaderboards rank by the exact amount only.
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

DEFAULT_COOLDOWN_SECONDS = 10
DEFAULT_COLD_BOOTH_MULTIPLIER = 1.50
DEFAULT_HIDDEN_BOUNTY_BONUS_IDR = 25_000
DEFAULT_MIN_STAMP_SPEND_IDR = 20_000

DEFAULT_CROSS_BOOTH_TELEPORT_SECONDS = 20
DEFAULT_RAPID_FIRE_WINDOW_SECONDS = 120
DEFAULT_RAPID_FIRE_PRIOR_TX_THRESHOLD = 3
DEFAULT_MERCHANT_BURST_WINDOW_SECONDS = 60
DEFAULT_MERCHANT_BURST_TX_THRESHOLD = 6
DEFAULT_HIGH_VALUE_ANOMALY_IDR = 10_000_000

# A stamp and the sale that earned it are written together; a claim takes one of
# the two times from the database clock.
STAMP_UNLOCK_TOLERANCE = timedelta(minutes=1)

# Sorts after nothing: only compared between visitors who have not bought yet.
_NO_PURCHASE = datetime.min.replace(tzinfo=timezone.utc)


def parse_timestamp(value: datetime | str | None, fallback: datetime | None = None) -> datetime:
    if value is None:
        return fallback or datetime.now(timezone.utc)
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    cleaned = value.strip()
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    dt = datetime.fromisoformat(cleaned)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def format_idr(amount: int) -> str:
    formatted = f"{abs(round(amount)):,}".replace(",", ".")
    sign = "-" if amount < 0 else ""
    return f"{sign}Rp {formatted}"


def min_stamp_spend(event: dict[str, Any]) -> int:
    """Rupiah one purchase needs for the booth stamp. 0 = any purchase."""
    value = event.get("min_stamp_spend_idr")
    return DEFAULT_MIN_STAMP_SPEND_IDR if value is None else int(value)


def _round_multiplier(value: float) -> float:
    return round(float(value) * 100) / 100


@dataclass(frozen=True)
class CooldownFraudEvaluation:
    allowed: bool
    cooldown_blocked: bool
    remaining_cooldown_seconds: int
    is_flagged: bool
    flag_reasons: list[str]
    flag_description: str | None


@dataclass(frozen=True)
class DualIdrCheckoutEvaluation:
    allowed: bool
    block_reason: str | None
    cooldown: CooldownFraudEvaluation
    cold_booth_active: bool
    multiplier_from_cold_booth: float
    hidden_bounty_triggered: bool
    hidden_bounty_bonus_idr: int
    actual_amount_idr: int
    multiplier_applied: float
    leaderboard_amount_idr: int
    should_unlock_booth_stamp: bool
    new_participant_actual_spent_idr: int
    new_participant_leaderboard_idr: int


@dataclass(frozen=True)
class VoidReversalEvaluation:
    valid: bool
    error_reason: str | None
    deduct_actual_idr: int
    deduct_leaderboard_idr: int
    should_reverse_booth_stamp: bool


def validate_anti_fraud_and_cooldown(
    *,
    tenant_event_id: str,
    actual_amount_idr: int,
    recent_participant_txs: list[dict[str, Any]],
    recent_tenant_txs: list[dict[str, Any]] | None = None,
    now: datetime | None = None,
    cooldown_seconds: int = DEFAULT_COOLDOWN_SECONDS,
) -> CooldownFraudEvaluation:
    now_dt = parse_timestamp(now)
    completed_txs = [tx for tx in recent_participant_txs if tx.get("status") == "completed"]

    latest_same_booth: datetime | None = None
    latest_other_booth: datetime | None = None
    scans_in_burst = 0
    burst_cutoff = now_dt - timedelta(seconds=DEFAULT_RAPID_FIRE_WINDOW_SECONDS)

    for tx in completed_txs:
        tx_dt = parse_timestamp(tx.get("created_at"), now_dt)
        if tx_dt > now_dt:
            continue
        tx_booth_id = str(tx["tenant_event_id"])
        if tx_booth_id == str(tenant_event_id):
            if latest_same_booth is None or tx_dt > latest_same_booth:
                latest_same_booth = tx_dt
        else:
            if latest_other_booth is None or tx_dt > latest_other_booth:
                latest_other_booth = tx_dt

        if tx_dt >= burst_cutoff:
            scans_in_burst += 1

    cooldown_blocked = False
    remaining_seconds = 0
    if latest_same_booth is not None and cooldown_seconds > 0:
        elapsed = (now_dt - latest_same_booth).total_seconds()
        if 0 <= elapsed < cooldown_seconds:
            cooldown_blocked = True
            remaining_seconds = int(math.ceil(cooldown_seconds - elapsed))

    flag_reasons: list[str] = []
    flag_notes: list[str] = []

    if latest_other_booth is not None:
        cross_delta = max(0, round((now_dt - latest_other_booth).total_seconds()))
        if cross_delta < DEFAULT_CROSS_BOOTH_TELEPORT_SECONDS:
            flag_reasons.append("RAPID_CROSS_BOOTH_SCAN")
            flag_notes.append(
                f"Scanned at another booth {cross_delta}s ago (<{DEFAULT_CROSS_BOOTH_TELEPORT_SECONDS}s)"
            )

    if scans_in_burst >= DEFAULT_RAPID_FIRE_PRIOR_TX_THRESHOLD:
        flag_reasons.append("RAPID_FIRE_SCAN_BURST")
        flag_notes.append(
            f"{scans_in_burst + 1} scans within {DEFAULT_RAPID_FIRE_WINDOW_SECONDS}s burst window"
        )

    if recent_tenant_txs:
        merchant_cutoff = now_dt - timedelta(seconds=DEFAULT_MERCHANT_BURST_WINDOW_SECONDS)
        recent_booth_count = sum(
            1
            for tx in recent_tenant_txs
            if tx.get("status") == "completed"
            and merchant_cutoff <= parse_timestamp(tx.get("created_at"), now_dt) <= now_dt
        )
        if recent_booth_count >= DEFAULT_MERCHANT_BURST_TX_THRESHOLD:
            flag_reasons.append("MERCHANT_TERMINAL_BURST")
            flag_notes.append(
                f"Booth processed {recent_booth_count + 1} checkouts within {DEFAULT_MERCHANT_BURST_WINDOW_SECONDS}s"
            )

    if actual_amount_idr >= DEFAULT_HIGH_VALUE_ANOMALY_IDR:
        flag_reasons.append("HIGH_VALUE_TRANSACTION")
        flag_notes.append(f"Single transaction >= {format_idr(DEFAULT_HIGH_VALUE_ANOMALY_IDR)}")

    return CooldownFraudEvaluation(
        allowed=not cooldown_blocked,
        cooldown_blocked=cooldown_blocked,
        remaining_cooldown_seconds=remaining_seconds,
        is_flagged=len(flag_reasons) > 0,
        flag_reasons=flag_reasons,
        flag_description="; ".join(flag_notes) if flag_notes else None,
    )


def calculate_dual_idr_checkout(
    *,
    actual_amount_idr: int,
    event: dict[str, Any],
    participant: dict[str, Any],
    tenant: dict[str, Any],
    recent_participant_txs: list[dict[str, Any]],
    recent_tenant_txs: list[dict[str, Any]] | None = None,
    existing_booth_stamp: bool = False,
    now: datetime | None = None,
    cooldown_seconds: int = DEFAULT_COOLDOWN_SECONDS,
    bounties_enabled: bool = True,
) -> DualIdrCheckoutEvaluation:
    """`tenant` is the booth (public.tenant_events row); a NULL cold_bounty_multiplier
    falls back to the event's. `recent_*_txs` carry `tenant_event_id`. With
    bounties off the credit is the amount paid, whatever the booth row says."""
    if actual_amount_idr <= 0:
        raise ValueError("actual_amount_idr must be a positive integer.")

    now_dt = parse_timestamp(now)

    cooldown = validate_anti_fraud_and_cooldown(
        tenant_event_id=str(tenant["id"]),
        actual_amount_idr=actual_amount_idr,
        recent_participant_txs=recent_participant_txs,
        recent_tenant_txs=recent_tenant_txs,
        now=now_dt,
        cooldown_seconds=cooldown_seconds,
    )

    cold_expires_raw = tenant.get("cold_bounty_expires_at")
    cold_expires = parse_timestamp(cold_expires_raw) if cold_expires_raw else None
    is_cold_active = bounties_enabled and bool(tenant.get("is_cold_bounty")) and (
        cold_expires is None or cold_expires > now_dt
    )
    configured_cold = float(
        tenant.get("cold_bounty_multiplier")
        or event.get("cold_bounty_multiplier")
        or DEFAULT_COLD_BOOTH_MULTIPLIER
    )
    cold_multiplier = _round_multiplier(max(1.0, configured_cold)) if is_cold_active else 1.0

    hidden_triggered = bounties_enabled and bool(tenant.get("is_hidden_bounty"))
    hidden_bonus = (
        max(
            0,
            int(
                tenant.get("hidden_bounty_bonus_idr")
                if tenant.get("hidden_bounty_bonus_idr") is not None
                else event.get("hidden_bounty_bonus_idr") or DEFAULT_HIDDEN_BOUNTY_BONUS_IDR
            ),
        )
        if hidden_triggered
        else 0
    )

    leaderboard_amount_idr = round(actual_amount_idr * cold_multiplier) + hidden_bonus

    if not cooldown.allowed:
        return DualIdrCheckoutEvaluation(
            allowed=False,
            block_reason=f"COOLDOWN_ACTIVE: Same-booth cooldown active. Retry in {cooldown.remaining_cooldown_seconds}s.",
            cooldown=cooldown,
            cold_booth_active=is_cold_active,
            multiplier_from_cold_booth=cold_multiplier,
            hidden_bounty_triggered=False,
            hidden_bounty_bonus_idr=0,
            actual_amount_idr=actual_amount_idr,
            multiplier_applied=1.0,
            leaderboard_amount_idr=actual_amount_idr,
            should_unlock_booth_stamp=False,
            new_participant_actual_spent_idr=int(participant["actual_spent_idr"]),
            new_participant_leaderboard_idr=int(participant["leaderboard_idr"]),
        )

    should_unlock_stamp = (not existing_booth_stamp) and (actual_amount_idr >= min_stamp_spend(event))

    return DualIdrCheckoutEvaluation(
        allowed=True,
        block_reason=None,
        cooldown=cooldown,
        cold_booth_active=is_cold_active,
        multiplier_from_cold_booth=cold_multiplier,
        hidden_bounty_triggered=hidden_triggered,
        hidden_bounty_bonus_idr=hidden_bonus,
        actual_amount_idr=actual_amount_idr,
        multiplier_applied=cold_multiplier,
        leaderboard_amount_idr=leaderboard_amount_idr,
        should_unlock_booth_stamp=should_unlock_stamp,
        new_participant_actual_spent_idr=int(participant["actual_spent_idr"]) + actual_amount_idr,
        new_participant_leaderboard_idr=int(participant["leaderboard_idr"]) + leaderboard_amount_idr,
    )


def stamp_keep_minimum(
    *,
    event_min_stamp_spend_idr: int,
    booth_stamp: dict[str, Any] | None,
    participant_transactions: list[dict[str, Any]],
) -> int:
    """The least a remaining sale needs to keep the visitor's booth stamp when
    another sale is undone.

    A new event minimum counts from then on. If the sale that earned this stamp
    was below it, the stamp came from an older, lower minimum: judging it by the
    new one would take it away with any unrelated void. The minimum of that time
    is not stored, so the amount of the earning sale stands in for it. That sale
    is the one credited (sold, or claimed) in the moment the stamp was unlocked.
    """
    if booth_stamp is None:
        return event_min_stamp_spend_idr
    unlocked_at = parse_timestamp(booth_stamp["unlocked_at"])

    def distance(tx: dict[str, Any]) -> timedelta:
        return abs(parse_timestamp(tx.get("claimed_at") or tx["created_at"]) - unlocked_at)

    earning_sale = min(
        (
            tx
            for tx in participant_transactions
            if str(tx["tenant_event_id"]) == str(booth_stamp["tenant_event_id"])
            and distance(tx) <= STAMP_UNLOCK_TOLERANCE
        ),
        key=distance,
        default=None,
    )
    if earning_sale is None:
        return event_min_stamp_spend_idr
    return min(event_min_stamp_spend_idr, int(earning_sale["actual_amount_idr"]))


def evaluate_void_reversal(
    *,
    tx_to_void: dict[str, Any],
    event_min_stamp_spend_idr: int,
    participant_transactions: list[dict[str, Any]],
    participant_has_booth_stamp: bool,
) -> VoidReversalEvaluation:
    if tx_to_void.get("status") == "voided":
        return VoidReversalEvaluation(
            valid=False,
            error_reason="Transaction has already been voided.",
            deduct_actual_idr=0,
            deduct_leaderboard_idr=0,
            should_reverse_booth_stamp=False,
        )

    still_qualifies = any(
        str(tx["id"]) != str(tx_to_void["id"])
        and tx.get("status") == "completed"
        and str(tx["tenant_event_id"]) == str(tx_to_void["tenant_event_id"])
        and int(tx["actual_amount_idr"]) >= event_min_stamp_spend_idr
        for tx in participant_transactions
    )

    return VoidReversalEvaluation(
        valid=True,
        error_reason=None,
        deduct_actual_idr=int(tx_to_void["actual_amount_idr"]),
        deduct_leaderboard_idr=int(tx_to_void["leaderboard_amount_idr"]),
        should_reverse_booth_stamp=participant_has_booth_stamp and (not still_qualifies),
    )


def _tie_order(entry: dict[str, Any]) -> tuple[Any, ...]:
    """Between equal totals: more booth stamps, then the earliest first
    purchase, then the lower user id."""
    first_tx_at = entry.get("first_tx_at")
    return (
        -int(entry["stamps_count"]),
        first_tx_at is None,
        parse_timestamp(first_tx_at, fallback=_NO_PURCHASE),
        str(entry["user_id"]),
    )


def compute_leaderboard_standing(entries: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """The entries of one event by confirmed Rupiah spend, best first: the order
    of idx_event_standings_rank.

    Adds `rank_position` and `gap_to_next_rank_idr`, the least extra spend that
    passes the visitor one rank up (None for #1). The mirror for Demo Mode is
    frontend/src/features/sales/eventStandings.ts: keep both in sync.
    """
    ordered = sorted(entries, key=lambda e: (-int(e["total_spend_idr"]), _tie_order(e)))
    ranked: list[dict[str, Any]] = []
    for rank, entry in enumerate(ordered, start=1):
        gap = None
        if rank > 1:
            ahead = ordered[rank - 2]
            # Reaching the same total is enough for whoever wins the tie.
            tie = 0 if _tie_order(entry) < _tie_order(ahead) else 1
            gap = int(ahead["total_spend_idr"]) - int(entry["total_spend_idr"]) + tie
        ranked.append({**entry, "rank_position": rank, "gap_to_next_rank_idr": gap})
    return ranked
