from __future__ import annotations

import re
from datetime import date
from typing import Annotated, Any, Literal

from pydantic import AliasChoices, BaseModel, Field, field_validator, model_validator

from .common import (
    BRAND_DESCRIPTION_MAX_LENGTH,
    CheckInMode,
    DEFAULT_MEETUP_LOCATIONS,
    EVENT_DESCRIPTION_MAX_LENGTH,
    EVENT_TIME_MAX_LENGTH,
    MAX_EVENT_IDR_SETTING,
    MAX_TICKETS_PER_IMPORT,
    MAX_VENUE_NAMES,
    OptionalIsoDatetime,
    StrUUID,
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
from .ticketing import TicketVerificationOut, TicketingConfigIn

# ASCII digits only: cashiers type it on any keypad.
NEW_VOID_PIN = re.compile(r"[0-9]{4,6}")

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
    min_stamp_spend_idr: int = Field(ge=0, le=MAX_EVENT_IDR_SETTING)
    admin_void_pin: str = Field(min_length=4, max_length=32)
    # Left out: open, also when the event verifies tickets.
    check_in_mode: CheckInMode | None = None
    cold_bounty_multiplier: float = Field(default=1.5, ge=1.0, le=5.0)
    hidden_bounty_bonus_idr: int = Field(default=25000, ge=0, le=MAX_EVENT_IDR_SETTING)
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
    """Partial update: omitted fields leave stored values unchanged. So does
    null, except for the schedule and venue, which null or blank text clears.
    """

    name: str | None = Field(
        default=None, min_length=2, max_length=120, validation_alias=AliasChoices("name", "title")
    )
    description: str | None = Field(default=None, max_length=EVENT_DESCRIPTION_MAX_LENGTH)
    venue_location: str | None = Field(
        default=None, max_length=400, validation_alias=AliasChoices("venue_location", "venue")
    )
    # Counts for sales from now on; stamps already earned stay.
    min_stamp_spend_idr: int | None = Field(
        default=None,
        ge=0,
        le=MAX_EVENT_IDR_SETTING,
        strict=True,
        validation_alias=AliasChoices("min_stamp_spend_idr", "min_spend_idr"),
    )
    # A new Void PIN. Blank keeps the current one, which stops working otherwise.
    admin_void_pin: str | None = Field(
        default=None,
        repr=False,
        validation_alias=AliasChoices("admin_void_pin", "global_void_pin"),
    )
    check_in_mode: CheckInMode | None = None
    meetup_locations: list[str] | None = None

    @field_validator("name", "description", mode="before")
    @classmethod
    def _trim(cls, v: Any) -> Any:
        return v.strip() if isinstance(v, str) else v

    @field_validator("admin_void_pin", mode="after")
    @classmethod
    def _check_new_void_pin(cls, v: str | None) -> str | None:
        pin = (v or "").strip()
        if not pin:
            return None
        if not NEW_VOID_PIN.fullmatch(pin):
            raise ValueError("Void PIN must be 4 to 6 digits.")
        return pin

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


class FloorTrafficBoothOut(BaseModel):
    """One registered booth and its confirmed (not voided) sales."""

    tenant_event_id: StrUUID
    tenant_id: StrUUID
    booth_number: str
    brand_name: str
    # Run by an organizer of the event: shown, but never a bounty target.
    is_organizer_booth: bool
    order_count: int
    unique_buyers: int
    total_revenue_idr: int
    last_sale_at: OptionalIsoDatetime = None


class FloorTrafficResponse(BaseModel):
    """GET /api/organizer/events/{event_id}/floor-traffic, coldest booth first."""

    event_id: StrUUID
    booths: list[FloorTrafficBoothOut]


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