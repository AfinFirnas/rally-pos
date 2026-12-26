from __future__ import annotations

from uuid import UUID

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator

from ..media import normalize_image_url
from .common import (
    BRAND_DESCRIPTION_MAX_LENGTH,
    MAX_PRICE_IDR,
    MAX_SALE_IDR,
    MAX_SORT_ORDER,
    MAX_STOCK_QTY,
    ItemType,
    normalize_social_handle,
)
from .digital import UnlockedAlbumOut
from .domain import (
    EventParticipantOut,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TenantOut,
    TransactionOut,
)
from .ticketing import TicketVerificationOut


class UpdateBrandProfileRequest(BaseModel):
    """Partial update of a brand, at an event or not. Omitted fields stay unchanged."""

    brand_name: str | None = Field(
        default=None,
        min_length=2,
        max_length=100,
        validation_alias=AliasChoices("brand_name", "booth_name"),
    )
    description: str | None = Field(default=None, max_length=BRAND_DESCRIPTION_MAX_LENGTH)
    default_stamp_image_url: str | None = None
    qris_payload: str | None = Field(default=None, max_length=600)
    social_handle: str | None = Field(default=None, max_length=200)

    @field_validator("social_handle", mode="after")
    @classmethod
    def _clean_social_handle(cls, v: str | None) -> str | None:
        return normalize_social_handle(v)

    @field_validator("default_stamp_image_url", "stamp_image_url", check_fields=False)
    @classmethod
    def _clean_stamp(cls, v: str | None) -> str | None:
        return normalize_image_url(v, allow_svg=True)


class UpdateBoothProfileRequest(UpdateBrandProfileRequest):
    """The same, plus what belongs to the brand's booth at one event."""

    booth_number: str | None = Field(default=None, min_length=1, max_length=20)
    stamp_image_url: str | None = None


class TenantEnvelope(BaseModel):
    tenant: TenantOut


class TenantEventEnvelope(BaseModel):
    tenant_event: TenantEventOut


class BoothEnvelope(BaseModel):
    tenant: TenantOut
    tenant_event: TenantEventOut


ITEM_NEEDS_ALBUM_MESSAGE = "Choose the photo pack this item unlocks."


class CreateBoothItemRequest(BaseModel):
    item_name: str = Field(min_length=1, max_length=100)
    price_idr: int = Field(gt=0, le=MAX_PRICE_IDR)
    sort_order: int | None = Field(default=None, ge=0, le=MAX_SORT_ORDER)
    is_active: bool = True
    image_url: str | None = None
    stock_qty: int | None = Field(default=None, ge=0, le=MAX_STOCK_QTY)
    item_type: ItemType = "physical"
    digital_album_id: UUID | None = None

    @field_validator("image_url")
    @classmethod
    def _clean_image(cls, v: str | None) -> str | None:
        return normalize_image_url(v)

    @model_validator(mode="after")
    def _check_album(self) -> "CreateBoothItemRequest":
        if self.item_type == "physical":
            self.digital_album_id = None
        elif self.digital_album_id is None:
            raise ValueError(ITEM_NEEDS_ALBUM_MESSAGE)
        return self


class UpdateBoothItemRequest(BaseModel):
    """Omitted fields stay unchanged; send null/"" to clear image_url or stock_qty.

    A digital / bundle item needs a digital_album_id; switching an item back to
    physical detaches its photo pack.
    """

    item_name: str | None = Field(default=None, min_length=1, max_length=100)
    price_idr: int | None = Field(default=None, gt=0, le=MAX_PRICE_IDR)
    is_active: bool | None = None
    sort_order: int | None = Field(default=None, ge=0, le=MAX_SORT_ORDER)
    image_url: str | None = None
    stock_qty: int | None = Field(default=None, ge=0, le=MAX_STOCK_QTY)
    item_type: ItemType | None = None
    digital_album_id: UUID | None = None

    @field_validator("image_url")
    @classmethod
    def _clean_image(cls, v: str | None) -> str | None:
        return normalize_image_url(v)

    @property
    def image_sent(self) -> bool:
        return "image_url" in self.model_fields_set

    @property
    def stock_sent(self) -> bool:
        return "stock_qty" in self.model_fields_set

    @property
    def type_sent(self) -> bool:
        return self.item_type is not None or "digital_album_id" in self.model_fields_set


class BoothItemEnvelope(BaseModel):
    item: TenantItemOut


class DeleteBoothItemResponse(BaseModel):
    ok: bool = True
    id: str


class BoothAnalyticsResponse(BaseModel):
    tenant: TenantOut
    tenant_event: TenantEventOut
    total_sales_idr: int
    completed_transactions_count: int
    voided_transactions_count: int
    total_buyers: int
    unique_stamps_count: int
    recent_transactions: list[TransactionOut]


class CheckoutItemIn(BaseModel):
    """One cart line. tenant_item_id is optional for ad-hoc/custom-amount lines."""

    tenant_item_id: str | None = Field(
        default=None, validation_alias=AliasChoices("tenant_item_id", "item_id")
    )
    item_name: str = Field(min_length=1, max_length=120)
    unit_price_idr: int = Field(ge=0, le=MAX_PRICE_IDR)
    quantity: int = Field(gt=0, le=999)


class PosCheckoutRequest(BaseModel):
    client_tx_id: str = Field(
        validation_alias=AliasChoices("client_tx_id", "transaction_uuid"),
        min_length=4,
        max_length=128,
    )
    event_id: str
    tenant_event_id: str = Field(validation_alias=AliasChoices("tenant_event_id", "tenant_id"))
    buyer_qr_code: str | None = Field(
        default=None,
        max_length=64,
        validation_alias=AliasChoices("buyer_qr_code", "visitor_code"),
    )
    actual_amount_idr: int = Field(gt=0, le=MAX_SALE_IDR)
    items: list[CheckoutItemIn] | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("items", "item_summary")
    )


class PosCheckoutResponse(BaseModel):
    transaction: TransactionOut
    participant: EventParticipantOut | None = None
    tenant_event: TenantEventOut
    unlocked_stamp: StampOut | None = None
    hidden_bounty_triggered: bool
    hidden_bounty_bonus_idr: int
    claim_token: str | None = None
    claim_expires_at: str | None = None
    stock_items: list[TenantItemOut] = Field(default_factory=list)
    # Phase 17b: photo packs this sale put into the visitor's My Collection.
    unlocked_albums: list[UnlockedAlbumOut] = Field(default_factory=list)


class PosReverseRequest(BaseModel):
    transaction_id: str
    admin_void_pin: str | None = Field(default=None, max_length=64)


class PosReverseResponse(BaseModel):
    transaction: TransactionOut
    participant: EventParticipantOut | None = None
    tenant_event: TenantEventOut
    reversed_stamp_id: str | None = None
    deduct_actual_idr: int
    deduct_leaderboard_idr: int
    stock_items: list[TenantItemOut] = Field(default_factory=list)


class ClaimOrderRequest(BaseModel):
    claim_token: str = Field(min_length=1, max_length=128)


class ClaimOrderResponse(BaseModel):
    """A claimed walk-up receipt as returned to the visitor.

    joined_event: this claim also created their pass (open events)."""

    transaction: TransactionOut
    participant: EventParticipantOut
    event_id: str
    event_name: str
    tenant_event_id: str
    booth_number: str
    brand_name: str
    unlocked_stamp: StampOut | None = None
    already_had_stamp: bool = False
    stamp_min_spend_idr: int
    hidden_bounty_triggered: bool = False
    hidden_bounty_bonus_idr: int = 0
    newly_claimed: bool = True
    joined_event: bool = False
    ticket_verification: TicketVerificationOut | None = None
    unlocked_albums: list[UnlockedAlbumOut] = Field(default_factory=list)


class RevokeClaimResponse(BaseModel):
    """Order returned to walk-up state with a fresh 15-minute claim token."""

    transaction: TransactionOut
    tenant_event: TenantEventOut
    claim_token: str
    claim_expires_at: str
    participant: EventParticipantOut | None = None
    reversed_stamp_id: str | None = None