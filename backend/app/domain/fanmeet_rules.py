"""Fanmeet board rules: order, gaps, supporter tiers and anonymous names.

Pure functions, no database and no FastAPI.
frontend/src/features/fanmeet/fanmeetRules.ts is the mirror used by the app
and by Demo Mode: keep both in sync.

Board order: highest total first; equal totals go to whoever bought first,
then to the lower user id, so two supporters never share a rank.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from typing import Any

PRIVATE_BOARD = "private"
# How many supporters each visibility shows to the public.
PUBLIC_BOARD_SIZE: Mapping[str, int] = {PRIVATE_BOARD: 0, "top3": 3, "top10": 10, "top20": 20}

MAX_SUPPORTER_TIERS = 5
TIER_NAME_MAX_LENGTH = 24
GOAL_LABEL_MAX_LENGTH = 60


# ----------------------------------------------------------------------------
# Order and gaps
# ----------------------------------------------------------------------------
@dataclass(frozen=True)
class Standing:
    """One supporter's place on a board. Somebody who has not bought yet has a
    total of 0 and no first purchase: they lose every tie."""

    total_spend_idr: int
    first_tx_at: datetime | None
    user_id: str


def _wins_tie(mine: Standing, other: Standing) -> bool:
    if mine.first_tx_at is None:
        return False
    if other.first_tx_at is None:
        return True
    return (mine.first_tx_at, mine.user_id) < (other.first_tx_at, other.user_id)


def is_ahead(mine: Standing, other: Standing) -> bool:
    if mine.total_spend_idr != other.total_spend_idr:
        return mine.total_spend_idr > other.total_spend_idr
    return _wins_tie(mine, other)


def rupiah_to_overtake(mine: Standing, ahead: Standing) -> int:
    """The least extra spend that puts `mine` ahead of `ahead`.

    Reaching the same total is enough for the earlier buyer; the later one
    needs one Rupiah more. 0 when `mine` is ahead already.
    """
    if is_ahead(mine, ahead):
        return 0
    return ahead.total_spend_idr - mine.total_spend_idr + (0 if _wins_tie(mine, ahead) else 1)


def rupiah_to_enter_board(mine: Standing, last_shown: Standing | None) -> int:
    """The least extra spend that puts `mine` on a public Top N board.

    `last_shown` is the supporter at rank N, or None while the board still has
    free places: then any purchase is enough.
    """
    if last_shown is not None:
        return rupiah_to_overtake(mine, last_shown)
    return 0 if mine.total_spend_idr > 0 else 1


# ----------------------------------------------------------------------------
# Supporter tiers
# ----------------------------------------------------------------------------
@dataclass(frozen=True)
class SupporterTier:
    name: str
    min_spend_idr: int


DEFAULT_SUPPORTER_TIERS: tuple[SupporterTier, ...] = (
    SupporterTier("Fan", 50_000),
    SupporterTier("Super Fan", 150_000),
    SupporterTier("VIP", 350_000),
    SupporterTier("Top Oshi", 750_000),
)


def check_supporter_tiers(tiers: Iterable[SupporterTier]) -> tuple[SupporterTier, ...]:
    """The tiers, or a ValueError a seller can act on."""
    checked = tuple(tiers)
    if not 1 <= len(checked) <= MAX_SUPPORTER_TIERS:
        raise ValueError(f"Use 1 to {MAX_SUPPORTER_TIERS} supporter tiers.")
    if any(tier.min_spend_idr <= 0 for tier in checked):
        raise ValueError("Every tier needs a minimum spend above Rp 0.")
    if any(low.min_spend_idr >= high.min_spend_idr for low, high in zip(checked, checked[1:])):
        raise ValueError("Each tier must need more Rupiah than the one before it.")
    if len({tier.name.casefold() for tier in checked}) != len(checked):
        raise ValueError("Tier names must be different.")
    return checked


def supporter_tiers(stored: Any) -> tuple[SupporterTier, ...]:
    """A brand's own tiers, or the defaults when it has none (or unusable ones)."""
    if not stored:
        return DEFAULT_SUPPORTER_TIERS
    try:
        return check_supporter_tiers(
            SupporterTier(str(tier["name"]), int(tier["min_spend_idr"])) for tier in stored
        )
    except (KeyError, TypeError, ValueError):
        return DEFAULT_SUPPORTER_TIERS


def resolve_tier(total_spend_idr: int, tiers: Iterable[SupporterTier]) -> SupporterTier | None:
    """The highest tier the total reaches; None below the first one."""
    reached = [tier for tier in tiers if total_spend_idr >= tier.min_spend_idr]
    return max(reached, key=lambda tier: tier.min_spend_idr, default=None)


# ----------------------------------------------------------------------------
# Names
# ----------------------------------------------------------------------------
@dataclass(frozen=True)
class PublicIdentity:
    display_name: str
    avatar_url: str | None
    is_anonymous: bool


def public_identity(*, rank: int, username: str, avatar_url: str | None, is_anonymous: bool) -> PublicIdentity:
    """Name and photo as shown on a board. The photo would identify an
    anonymous visitor just as well as the name."""
    if is_anonymous:
        return PublicIdentity(f"Anonymous Supporter #{rank}", None, True)
    return PublicIdentity(username, avatar_url or None, False)
