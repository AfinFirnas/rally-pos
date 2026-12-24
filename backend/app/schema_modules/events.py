from __future__ import annotations

from datetime import date
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator

from .common import (
    BRAND_DESCRIPTION_MAX_LENGTH,
    CheckInMode,
    DEFAULT_MEETUP_LOCATIONS,
    EVENT_DESCRIPTION_MAX_LENGTH,
    EVENT_TIME_MAX_LENGTH,
    MAX_SCORING_IDR,
    MAX_STAMP_BONUS_POINTS,
    MAX_TICKETS_PER_IMPORT,
    MAX_VENUE_NAMES,
    TICKET_CODE_MAX_LENGTH,
    TicketRoleType,
    UserTypeCode,
    VENUE_LOCATION_MAX_LENGTH,
    VENUE_NAME_MAX_LENGTH,
    check_event_date_range,
    clean_optional_text,
    normalize_meetup_locations,
    normalize_social_handle,
)
from .domain import (
    EventChatMessageOut,
    EventOut,
    EventParticipantOut,
    StampOut,
    TenantEventOut,
    TenantItemOut,
    TenantOut,
    TicketUidOut,
    TransactionOut,
    UserOut,
)
from ..sales.scoring import (
    DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH,
    DEFAULT_SPEND_POINT_STEP,
    DEFAULT_STAMP_BONUS_POINTS,
)
from .ticketing import TicketVerificationOut, TicketingConfigIn

LedgerStatusFilter = Literal["all", "completed", "voided", "flagged"]


class EventsBootstrapResponse(BaseModel):
    events: list[EventOut]
    participants: list[EventParticipantOut]
    tenants: list[TenantOut]
    tenant_events: list[TenantEventOut]
    tenant_items: list[TenantItemOut]
    stamps: list[StampOut]
    transactions: list[TransactionOut]
    ticket_uids: list[TicketUidOut]
    meetups: list[EventChatMessageOut]
    users: list[UserOut]


class EventDetailResponse(BaseModel):
    event: EventOut
    tenants: list[TenantOut]
    tenant_events: list[TenantEventOut]
    tenant_items: list[TenantItemOut]
    participants_count: int
    my_participant: EventParticipantOut | None = None
    my_tenant: TenantOut | None = None
    my_tenant_event: TenantEventOut | None = None


class CheckInRequest(BaseModel):
    """Merchant tickets register a booth (tenant_events) for the caller's brand."""

    uid_code: str = Field(min_length=3, max_length=TICKET_CODE_MAX_LENGTH)
    booth_number: str | None = Field(default=None, max_length=20)
    tenant_id: str | None = None
    brand_name: str | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("brand_name", "booth_name")
    )
    brand_description: str | None = Field(
        default=None,
        max_length=BRAND_DESCRIPTION_MAX_LENGTH,
        validation_alias=AliasChoices("brand_description", "booth_bio"),
    )


class CheckInResponse(BaseModel):
    event: EventOut
    role_type: UserTypeCode
    participant: EventParticipantOut
    tenant: TenantOut | None = None
    tenant_event: TenantEventOut | None = None
    is_new_brand: bool = False
    check_in_stamp: StampOut
    ticket_uid: TicketUidOut | None = None
    user: UserOut | None = None
    is_new_join: bool
    ticket_verification: TicketVerificationOut | None = None


class LinkBoothRequest(BaseModel):
    uid_code: str = Field(min_length=3, max_length=TICKET_CODE_MAX_LENGTH)
    booth_number: str | None = Field(default=None, max_length=20)
    tenant_id: str | None = None
    brand_name: str | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("brand_name", "booth_name")
    )
    brand_description: str | None = Field(
        default=None,
        max_length=BRAND_DESCRIPTION_MAX_LENGTH,
        validation_alias=AliasChoices("brand_description", "bio"),
    )


class CreateTenantProfileRequest(BaseModel):
    """Phase 11: one-time, account-level Tenant brand (no event, booth, or ticket)."""

    brand_name: str = Field(
        min_length=2,
        max_length=100,
        validation_alias=AliasChoices("brand_name", "booth_name"),
    )
    description: str | None = Field(
        default=None,
        max_length=BRAND_DESCRIPTION_MAX_LENGTH,
        validation_alias=AliasChoices("description", "brand_description", "bio"),
    )
    qris_payload: str | None = Field(default=None, max_length=600)
    social_handle: str | None = Field(default=None, max_length=200)

    @field_validator("brand_name", mode="before")
    @classmethod
    def _clean_brand_name(cls, v: Any) -> Any:
        return " ".join(v.split()) if isinstance(v, str) else v

    @field_validator("social_handle", mode="after")
    @classmethod
    def _clean_social_handle(cls, v: str | None) -> str | None:
        return normalize_social_handle(v)


class TenantProfileResponse(BaseModel):
    user: UserOut
    tenant: TenantOut


class LinkBoothResponse(BaseModel):
    user: UserOut
    tenant: TenantOut
    tenant_event: TenantEventOut
    is_new_brand: bool = False
    participant: EventParticipantOut
    check_in_stamp: StampOut
    ticket_uid: TicketUidOut | None = None


class EventScheduleFields(BaseModel):
    """Migration 008 schedule & venue. Blank text means unset."""

    start_date: date | None = None
    end_date: date | None = None
    event_time: str | None = Field(default=None, max_length=200)
    venue_location: str | None = Field(default=None, max_length=400)

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def _blank_date_is_none(cls, v: Any) -> Any:
        return None if isinstance(v, str) and not v.strip() else v

    @field_validator("event_time", mode="after")
    @classmethod
    def _clean_event_time(cls, v: str | None) -> str | None:
        return clean_optional_text(v, EVENT_TIME_MAX_LENGTH, "Event time")

    @field_validator("venue_location", mode="after")
    @classmethod
    def _clean_venue_location(cls, v: str | None) -> str | None:
        return clean_optional_text(v, VENUE_LOCATION_MAX_LENGTH, "Location / venue")


class CreateEventRequest(EventScheduleFields):
    name: str = Field(min_length=2, max_length=120)
    description: str = Field(default="", max_length=EVENT_DESCRIPTION_MAX_LENGTH)
    min_stamp_spend_idr: int = Field(ge=0, le=MAX_SCORING_IDR)
    stamp_bonus_points: int = Field(default=DEFAULT_STAMP_BONUS_POINTS, ge=0, le=MAX_STAMP_BONUS_POINTS)
    spend_point_step: int = Field(default=DEFAULT_SPEND_POINT_STEP, gt=0, le=MAX_SCORING_IDR)
    # null = no cap.
    max_pointable_spend_per_booth: int | None = Field(
        default=DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH, ge=0, le=MAX_SCORING_IDR
    )
    admin_void_pin: str = Field(min_length=4, max_length=32)
    # Left out: ticket-only when the event verifies tickets, else open.
    check_in_mode: CheckInMode | None = None
    cold_bounty_multiplier: float = Field(default=1.5, ge=1.0, le=5.0)
    hidden_bounty_bonus_idr: int = Field(default=25000, ge=0, le=MAX_SCORING_IDR)
    venue_zones: list[Annotated[str, Field(max_length=VENUE_NAME_MAX_LENGTH)]] | None = Field(
        default=None, max_length=MAX_VENUE_NAMES
    )
    meetup_locations: list[str] = Field(default_factory=lambda: list(DEFAULT_MEETUP_LOCATIONS))
    ticketing_verification: TicketingConfigIn | None = None

    @field_validator("meetup_locations")
    @classmethod
    def _clean_meetup_locations(cls, v: list[str]) -> list[str]:
        return normalize_meetup_locations(v)

    @model_validator(mode="after")
    def _check_dates(self) -> "CreateEventRequest":
        check_event_date_range(self.start_date, self.end_date)
        if self.end_date is not None and self.end_date == self.start_date:
            self.end_date = None
        return self


class UpdateEventRequest(EventScheduleFields):
    """Partial update: omitted fields leave stored values unchanged.

    `max_pointable_spend_per_booth: null` removes the cap; null for the other
    two scoring fields and for check_in_mode means unchanged.
    """

    check_in_mode: CheckInMode | None = None
    meetup_locations: list[str] | None = None
    stamp_bonus_points: int | None = Field(default=None, ge=0, le=MAX_STAMP_BONUS_POINTS)
    spend_point_step: int | None = Field(default=None, gt=0, le=MAX_SCORING_IDR)
    max_pointable_spend_per_booth: int | None = Field(default=None, ge=0, le=MAX_SCORING_IDR)

    @field_validator("meetup_locations")
    @classmethod
    def _clean_meetup_locations(cls, v: list[str] | None) -> list[str] | None:
        return None if v is None else normalize_meetup_locations(v)


class EventEnvelope(BaseModel):
    event: EventOut


class UpdateEventStatusRequest(BaseModel):
    status: Literal["active", "archived"]


class UpdateEventStatusResponse(BaseModel):
    event: EventOut
    welcome_announcement: EventChatMessageOut | None = None


class TicketImportItem(BaseModel):
    uid_code: str = Field(min_length=3, max_length=TICKET_CODE_MAX_LENGTH)
    role_type: TicketRoleType


class CreateEventTicketsRequest(BaseModel):
    mode: Literal["generate", "import"]
    role_type: TicketRoleType | None = None
    count: int | None = Field(default=10, ge=1, le=50)
    tickets: list[TicketImportItem] | None = Field(default=None, max_length=MAX_TICKETS_PER_IMPORT)

    @model_validator(mode="after")
    def validate_mode_fields(self) -> "CreateEventTicketsRequest":
        if self.mode == "generate" and not self.role_type:
            raise ValueError("role_type is required when mode='generate'.")
        if self.mode == "import" and not self.tickets:
            raise ValueError("tickets list is required when mode='import'.")
        return self


class TicketsListResponse(BaseModel):
    tickets: list[TicketUidOut]


class ActivateColdBountyRequest(BaseModel):
    tenant_event_ids: list[str] = Field(
        min_length=1, max_length=3, validation_alias=AliasChoices("tenant_event_ids", "tenant_ids")
    )
    multiplier: float = Field(default=1.5, ge=1.0, le=5.0)
    duration_minutes: int = Field(default=30, ge=5, le=240)


class ActivateColdBountyResponse(BaseModel):
    tenant_events: list[TenantEventOut]
    announcement: EventChatMessageOut | None = None


class ToggleHiddenBountyRequest(BaseModel):
    is_hidden_bounty: bool


class RotateHiddenBountyRequest(BaseModel):
    count: int | None = Field(default=None, ge=1, le=20)


class TenantEventsListResponse(BaseModel):
    tenant_events: list[TenantEventOut]


class TransactionEnvelope(BaseModel):
    transaction: TransactionOut


class LedgerEntryOut(BaseModel):
    """One Master Dual-IDR Ledger row for /admin."""

    transaction: TransactionOut
    event_name: str
    booth_number: str
    brand_name: str
    visitor_username: str
    visitor_qr: str
    is_walk_up: bool = False


class LedgerPageResponse(BaseModel):
    entries: list[LedgerEntryOut]
    total_count: int
    has_more: bool
    next_cursor: str | None = None
    limit: int