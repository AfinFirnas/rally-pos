"""Phase 17a: a booth's Top Supporters board and thank-you perks."""

from __future__ import annotations

from pydantic import BaseModel, Field, field_validator, model_validator

from .common import (
    PERK_NOTE_MAX_LENGTH,
    IsoDatetime,
    OptionalIsoDatetime,
    SupporterBoardVisibility,
    SupporterScope,
    clean_optional_text,
)


class SupporterOut(BaseModel):
    """One supporter as the seller sees them. user_id only addresses the perk
    endpoint: for anonymous visitors it is a stand-in, not their account id."""

    rank: int
    user_id: str
    display_name: str
    avatar_url: str | None = None
    is_anonymous: bool
    total_spend_idr: int
    transaction_count: int
    items_count: int
    last_visit_at: IsoDatetime
    perk_claimed: bool = False
    perk_note: str | None = None


class SupportersResponse(BaseModel):
    booth_id: str
    event_id: str
    scope: SupporterScope
    visibility: SupporterBoardVisibility
    supporters: list[SupporterOut]


class PublicSupporterOut(BaseModel):
    """What other visitors may see: no user id, visit times, items or perks."""

    rank: int
    display_name: str
    avatar_url: str | None = None
    total_spend_idr: int
    is_current_user: bool = False


class PublicSupportersResponse(BaseModel):
    visibility: SupporterBoardVisibility
    supporters: list[PublicSupporterOut] = Field(default_factory=list)


class UpdateSupporterSettingsRequest(BaseModel):
    supporter_board_visibility: SupporterBoardVisibility


class SupporterSettingsOut(BaseModel):
    supporter_board_visibility: SupporterBoardVisibility


class UpdateSupporterPerkRequest(BaseModel):
    """Partial update. `perk_note: null` or "" clears the note."""

    perk_claimed: bool | None = None
    perk_note: str | None = Field(default=None, max_length=400)

    @field_validator("perk_note")
    @classmethod
    def _clean_note(cls, v: str | None) -> str | None:
        return clean_optional_text(v, PERK_NOTE_MAX_LENGTH, "Perk note")

    @model_validator(mode="after")
    def _something_to_change(self) -> "UpdateSupporterPerkRequest":
        if self.perk_claimed is None and not self.note_sent:
            raise ValueError("Send perk_claimed or perk_note.")
        return self

    @property
    def note_sent(self) -> bool:
        return "perk_note" in self.model_fields_set


class SupporterPerkOut(BaseModel):
    user_id: str
    scope: SupporterScope
    perk_claimed: bool
    perk_note: str | None = None
    claimed_at: OptionalIsoDatetime = None
