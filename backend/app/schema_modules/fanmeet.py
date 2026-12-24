"""Phase 19: the public fanmeet page of one booth, and its settings."""

from __future__ import annotations

from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..domain.fanmeet_rules import (
    GOAL_LABEL_MAX_LENGTH,
    MAX_SUPPORTER_TIERS,
    TIER_NAME_MAX_LENGTH,
    SupporterTier,
    check_supporter_tiers,
)
from .common import MAX_SALE_IDR, EventStatus, SupporterBoardVisibility, SupporterScope, clean_optional_text

# Whole Rupiah as a JSON number: no strings, no decimals.
RupiahTarget = Annotated[int, Field(strict=True, gt=0, le=MAX_SALE_IDR)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


def _required_text(value: str, max_length: int, label: str) -> str:
    text = clean_optional_text(value, max_length, label)
    if text is None:
        raise ValueError(f"{label} cannot be empty.")
    return text


# ----------------------------------------------------------------------------
# Settings (seller)
# ----------------------------------------------------------------------------
class SupporterTierSetting(_Strict):
    name: str = Field(max_length=100)
    min_spend_idr: RupiahTarget

    @field_validator("name")
    @classmethod
    def _clean_name(cls, v: str) -> str:
        return _required_text(v, TIER_NAME_MAX_LENGTH, "Tier name")


class FanmeetGoalSetting(_Strict):
    target_idr: RupiahTarget
    label: str = Field(max_length=200)

    @field_validator("label")
    @classmethod
    def _clean_label(cls, v: str) -> str:
        return _required_text(v, GOAL_LABEL_MAX_LENGTH, "Goal label")


def check_tier_settings(tiers: list[SupporterTierSetting] | None) -> list[SupporterTierSetting] | None:
    if tiers is not None:
        check_supporter_tiers(SupporterTier(tier.name, tier.min_spend_idr) for tier in tiers)
    return tiers


class FanmeetSettingsOut(BaseModel):
    supporter_board_visibility: SupporterBoardVisibility
    fanmeet_goal: FanmeetGoalSetting | None = None
    supporter_tiers: list[SupporterTierSetting] = Field(max_length=MAX_SUPPORTER_TIERS)
    # The brand has not set tiers of its own.
    uses_default_tiers: bool = True


# ----------------------------------------------------------------------------
# The public page. Explicit fields only: no user ids, purchases, menu, stock or
# booth sales, and nothing at all about supporters while the board is private.
# ----------------------------------------------------------------------------
class FanmeetGoalOut(_Strict):
    label: str
    target_idr: int
    raised_idr: int


class FanmeetSupporterOut(_Strict):
    rank: int
    display_name: str
    avatar_url: str | None = None
    is_anonymous: bool
    total_spend_idr: int
    tier: str | None = None


class FanmeetBoardOut(_Strict):
    event_id: str
    event_name: str
    event_status: EventStatus
    booth_id: str
    booth_number: str
    brand_name: str
    image_url: str | None = None
    scope: SupporterScope
    visibility: SupporterBoardVisibility
    # How many places the seller shows. 0 while private.
    board_size: int
    supporter_count: int | None = None
    goal: FanmeetGoalOut | None = None
    tiers: list[SupporterTierSetting] = Field(default_factory=list)
    supporters: list[FanmeetSupporterOut] = Field(default_factory=list)


class MyFanmeetStandingOut(_Strict):
    """The signed-in visitor on one board. Everything is null while it is private."""

    scope: SupporterScope
    visibility: SupporterBoardVisibility
    board_size: int
    # None = no purchase at this booth yet.
    rank: int | None = None
    total_spend_idr: int | None = None
    tier: str | None = None
    # Extra spend that puts the visitor ahead of the next rank; None for #1 and without a rank.
    gap_to_next_rank_idr: int | None = None
    # Extra spend that puts them on the public Top N; 0 when they are on it.
    gap_to_board_idr: int | None = None
