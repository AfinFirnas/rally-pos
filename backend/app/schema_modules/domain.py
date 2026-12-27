from __future__ import annotations

from typing import Any

from pydantic import Field, computed_field, field_validator, model_validator

from ..config import bounties_enabled
from ..identity.passwords import account_has_password
from ..identity.roles import MERCHANT, ORGANIZER
from ..meetup_timers import MeetupStatus, meetup_status
from ..services.ticketing.redaction import mask_ticket_code
from .common import (
    ApiBaseModel,
    ChatMessageType,
    ChatSenderRole,
    CheckInMode,
    CoercedFloat,
    DEFAULT_MEETUP_LOCATIONS,
    EventStatus,
    IsoDatetime,
    ItemType,
    OptionalCoercedFloat,
    OptionalIsoDatetime,
    OptionalPlainDate,
    OptionalStrUUID,
    StampType,
    StrUUID,
    SupporterBoardVisibility,
    TransactionStatus,
    UserTypeCode,
    UuidStrList,
    ViewMode,
)


class EventRoleOut(ApiBaseModel):
    """An event-scoped role assignment (user_role_assignments.event_id IS NOT NULL)."""

    event_id: str
    role: UserTypeCode


class UserOut(ApiBaseModel):
    id: StrUUID
    email: str
    username: str
    password_hash: str = ""
    roles: list[UserTypeCode]
    event_roles: list[EventRoleOut] = Field(default_factory=list)
    active_view_mode: ViewMode
    lifetime_actual_spent_idr: int = 0
    lifetime_sales_idr: int = 0
    events_count: int = 0
    earned_badges: list[str] = Field(default_factory=list)
    anonymous_leaderboard: bool = False
    avatar_url: str | None = None
    has_password: bool = True
    kyuucon_linked: bool = False
    # Permanent User QR (migration 017): the account's own, "" for everybody else's.
    user_qr_code: str = ""
    created_at: IsoDatetime
    updated_at: IsoDatetime

    @model_validator(mode="before")
    @classmethod
    def _derive_auth_flags(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        extra: dict[str, Any] = {}
        if "has_password" not in data:
            extra["has_password"] = account_has_password(data.get("password_hash"))
        if "kyuucon_linked" not in data:
            extra["kyuucon_linked"] = bool(data.get("kyuucon_sub"))
        return {**data, **extra} if extra else data

    @field_validator("anonymous_leaderboard", mode="before")
    @classmethod
    def _coerce_anonymous(cls, v: Any) -> bool:
        return bool(v)

    @field_validator("password_hash", mode="before")
    @classmethod
    def _redact_hash(cls, _: Any) -> str:
        return ""

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_merchant(self) -> bool:
        return MERCHANT in self.roles

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_admin(self) -> bool:
        return ORGANIZER in self.roles


class PublicEventOut(ApiBaseModel):
    """Phase 16: event fields safe for the anonymous landing page."""

    id: str
    name: str
    description: str
    date: str | None = None
    end_date: str | None = None
    time: str | None = None
    location: str | None = None
    status: EventStatus
    booth_count: int = 0
    ticketing_label: str | None = None
    banner_url: str | None = None


class PublicEventsResponse(ApiBaseModel):
    events: list[PublicEventOut]


class EventOut(ApiBaseModel):
    id: StrUUID
    name: str
    description: str
    status: EventStatus
    min_stamp_spend_idr: int
    # Organizers only; blank, with has_void_pin false, for everyone else.
    admin_void_pin: str = ""
    has_void_pin: bool = False
    # Ticket-only until migration 017 adds the setting.
    check_in_mode: CheckInMode = "ticket_required"
    cold_bounty_multiplier: CoercedFloat
    hidden_bounty_bonus_idr: int
    venue_zones: list[str] = Field(default_factory=list)
    meetup_locations: list[str] = Field(default_factory=lambda: list(DEFAULT_MEETUP_LOCATIONS))
    event_date: OptionalIsoDatetime = None
    start_date: OptionalPlainDate = None
    end_date: OptionalPlainDate = None
    event_time: str | None = None
    venue_location: str | None = None
    # A path of this API that works without a session; None = no banner uploaded.
    banner_url: str | None = None
    started_at: OptionalIsoDatetime = None
    ended_at: OptionalIsoDatetime = None
    created_by: OptionalStrUUID = None
    created_at: IsoDatetime
    updated_at: IsoDatetime
    ticketing_provider_type: str | None = None
    ticketing_enabled: bool = False
    # Visitors who joined; None where a response does not count them.
    participants_count: int | None = None

    @model_validator(mode="after")
    def _report_void_pin(self) -> "EventOut":
        self.has_void_pin = bool(self.admin_void_pin)
        return self


class TicketUidOut(ApiBaseModel):
    id: StrUUID
    event_id: StrUUID
    uid_code: str
    role_type: UserTypeCode
    claimed_by_user_id: OptionalStrUUID = None
    claimed_at: OptionalIsoDatetime = None
    created_at: IsoDatetime


class EventParticipantOut(ApiBaseModel):
    id: StrUUID
    event_id: StrUUID
    user_id: StrUUID
    qr_code: str
    actual_spent_idr: int
    leaderboard_idr: int
    # The event leaderboard's figures: confirmed spend, stamps, rank and the
    # least extra spend to the next rank (None for #1). None where a response
    # does not compute them.
    total_spend_idr: int | None = None
    stamps_count: int | None = None
    rank_position: int | None = None
    gap_to_next_rank_idr: int | None = None
    created_at: IsoDatetime
    updated_at: IsoDatetime
    external_ticket_masked: str | None = None
    holder_name: str | None = None
    ticket_tier: str | None = None
    last_verified_at: OptionalIsoDatetime = None
    # The pass is backed by a ticket; None where the viewer may not know.
    is_verified_attendee: bool | None = None

    @model_validator(mode="before")
    @classmethod
    def _mask_external_ticket(cls, data: Any) -> Any:
        if isinstance(data, dict) and "external_ticket_code" in data:
            copied = dict(data)
            raw = copied.pop("external_ticket_code")
            copied.setdefault("external_ticket_masked", mask_ticket_code(raw) if raw else None)
            return copied
        return data


class TenantOut(ApiBaseModel):
    """Global, persistent merchant brand (public.tenants)."""

    id: StrUUID
    owner_user_id: StrUUID
    brand_name: str
    description: str = ""
    default_stamp_image_url: str | None = None
    qris_payload: str | None = None
    social_handle: str | None = None
    supporter_board_visibility: SupporterBoardVisibility = "private"
    created_at: IsoDatetime
    updated_at: IsoDatetime


class TenantEventOut(ApiBaseModel):
    """A brand's booth in one event (public.tenant_events) plus total_buyers."""

    id: StrUUID
    tenant_id: StrUUID
    event_id: StrUUID
    booth_number: str
    stamp_image_url: str | None = None
    event_sales_idr: int
    unique_stamps_count: int
    total_buyers: int = 0
    is_cold_bounty: bool
    cold_bounty_expires_at: OptionalIsoDatetime = None
    cold_bounty_multiplier: OptionalCoercedFloat = None
    is_hidden_bounty: bool
    hidden_bounty_bonus_idr: int
    created_at: IsoDatetime
    updated_at: IsoDatetime

    @model_validator(mode="after")
    def _hide_switched_off_bounties(self) -> "TenantEventOut":
        # Here, because every booth leaves the server through this model. The
        # row keeps its values, so switching bounties back on loses nothing.
        if not bounties_enabled():
            self.is_cold_bounty = False
            self.cold_bounty_expires_at = None
            self.cold_bounty_multiplier = None
            self.is_hidden_bounty = False
            self.hidden_bounty_bonus_idr = 0
        return self


class TenantItemOut(ApiBaseModel):
    """Reusable menu item of a global brand (tenant_id = tenants.id)."""

    id: StrUUID
    tenant_id: StrUUID
    item_name: str
    price_idr: int
    sort_order: int
    is_active: bool
    image_url: str | None = None
    stock_qty: int | None = None
    # Phase 17b: selling a digital / bundle item unlocks this photo pack.
    item_type: ItemType = "physical"
    digital_album_id: OptionalStrUUID = None
    created_at: IsoDatetime


class StampOut(ApiBaseModel):
    id: StrUUID
    event_id: StrUUID
    participant_id: StrUUID
    tenant_event_id: OptionalStrUUID = None
    stamp_type: StampType
    unlocked_at: IsoDatetime


class TransactionItemOut(ApiBaseModel):
    """Immutable receipt line snapshot (public.transaction_items)."""

    id: StrUUID
    transaction_id: StrUUID
    tenant_item_id: OptionalStrUUID = None
    item_name_snapshot: str
    unit_price_idr: int
    quantity: int
    subtotal_idr: int
    digital_album_id: OptionalStrUUID = None
    created_at: IsoDatetime


class TransactionOut(ApiBaseModel):
    """A sale. participant_id is None for an unclaimed walk-up sale.

    Never carries claim_token (that bearer secret stays on POS checkout/revoke responses).
    """

    id: StrUUID
    client_tx_id: str | None = None
    event_id: StrUUID
    participant_id: OptionalStrUUID = None
    tenant_event_id: StrUUID
    actual_amount_idr: int
    leaderboard_amount_idr: int
    multiplier_applied: CoercedFloat
    hit_hidden_bounty: bool
    hidden_bounty_bonus_idr: int
    status: TransactionStatus
    is_flagged: bool
    flag_reason: str | None = None
    items: list[TransactionItemOut] = Field(default_factory=list)
    voided_at: OptionalIsoDatetime = None
    voided_by_user_id: OptionalStrUUID = None
    claim_expires_at: OptionalIsoDatetime = None
    claimed_at: OptionalIsoDatetime = None
    created_at: IsoDatetime


class EventChatMessageOut(ApiBaseModel):
    id: StrUUID
    event_id: StrUUID
    sender_user_id: StrUUID
    sender_username: str
    sender_role: ChatSenderRole
    message_type: ChatMessageType
    announcement_text: str | None = None
    target_character: str | None = None
    target_location: str | None = None
    target_activity: str | None = None
    interested_user_ids: UuidStrList = Field(default_factory=list)
    is_pinned: bool
    expires_at: OptionalIsoDatetime = None
    closed_at: OptionalIsoDatetime = None
    status: MeetupStatus = "active"
    created_at: IsoDatetime

    @model_validator(mode="before")
    @classmethod
    def _derive_status(cls, data: Any) -> Any:
        if isinstance(data, dict) and not data.get("status"):
            return {**data, "status": meetup_status(data)}
        return data