from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    Field,
    computed_field,
    field_validator,
    model_validator,
)

from .identity.display_names import normalize_display_name
from .identity.passwords import NEW_PASSWORD_MAX_LENGTH, account_has_password
from .media import normalize_image_url
from .meetup_timers import (
    MEETUP_DURATION_MAX_MINUTES,
    MEETUP_DURATION_MIN_MINUTES,
    MeetupStatus,
    meetup_status,
)
from .identity.roles import MERCHANT, ORGANIZER
from .services.ticketing.redaction import mask_ticket_code

ViewMode = Literal["buyer", "merchant"]
EventStatus = Literal["draft", "active", "archived"]
# Ticket codes an organizer can create; stored tickets may reference any user_types.code.
TicketRoleType = Literal["buyer", "merchant"]
# user_types.code (system: buyer, merchant, organizer, staff; custom codes allowed).
UserTypeCode = str
StampType = Literal["checkin", "booth"]
TransactionStatus = Literal["completed", "voided"]
ChatSenderRole = Literal["organizer", "buyer", "merchant"]
ChatMessageType = Literal["admin_announcement", "looking_for"]
DemoPresetRole = Literal["fresh_buyer", "active_buyer", "merchant", "admin"]

DEFAULT_MEETUP_LOCATIONS: tuple[str, ...] = ("Main Stage", "Photo Zone A", "Cosplay Lounge", "Food Court")


def normalize_meetup_locations(values: list[str]) -> list[str]:
    """Trim, reject blanks, de-duplicate (case-insensitive, first wins), require at least one."""
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in values:
        location = raw.strip()
        if not location:
            raise ValueError("Meetup locations cannot be empty.")
        key = location.casefold()
        if key not in seen:
            seen.add(key)
            cleaned.append(location)
    if not cleaned:
        raise ValueError("At least one meetup location is required.")
    return cleaned


def _to_iso(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat().replace("+00:00", "Z")
    return value


def _to_str(value: Any) -> Any:
    if isinstance(value, UUID):
        return str(value)
    return value


class ApiBaseModel(BaseModel):
    model_config = ConfigDict(from_attributes=True, populate_by_name=True)


# ============================================================================
# CORE DOMAIN MODELS (1:1 WITH src/types/types.ts)
# ============================================================================


class EventRoleOut(ApiBaseModel):
    """An event-scoped role assignment (user_role_assignments.event_id IS NOT NULL)."""

    event_id: str
    role: UserTypeCode


class UserOut(ApiBaseModel):
    id: str
    email: str
    username: str
    password_hash: str = ""
    # Global roles from user_role_assignments (event_id IS NULL). Required on
    # purpose: a row loaded without attach_roles() must fail loudly, never
    # serialize as an unprivileged user.
    roles: list[UserTypeCode]
    event_roles: list[EventRoleOut] = Field(default_factory=list)
    active_view_mode: ViewMode
    lifetime_actual_spent_idr: int = 0
    lifetime_sales_idr: int = 0
    events_count: int = 0
    earned_badges: list[str] = Field(default_factory=list)
    # Phase 5 (migration 003). Rows read before the migration has run have no
    # such column and fall back to False (handle visible).
    anonymous_leaderboard: bool = False
    # Phase 6 (migration 004): optional 1:1 profile photo. None before the
    # migration has run, and for users without a photo (UI shows the initial).
    avatar_url: str | None = None
    # False for accounts that only sign in through an external provider
    # (e.g. Google): the client hides "Change Password" for them. Derived from
    # the stored hash before it is redacted below.
    has_password: bool = True
    # Phase 15 (migration 013): signs in with "Continue with KYUUCON". The
    # KYUUCON `sub` itself is never returned.
    kyuucon_linked: bool = False
    created_at: str
    updated_at: str

    @model_validator(mode="before")
    @classmethod
    def _derive_has_password(cls, data: Any) -> Any:
        if isinstance(data, dict):
            extra: dict[str, Any] = {}
            if "has_password" not in data:
                extra["has_password"] = account_has_password(data.get("password_hash"))
            if "kyuucon_linked" not in data:
                extra["kyuucon_linked"] = bool(data.get("kyuucon_sub"))
            if extra:
                return {**data, **extra}
        return data

    @field_validator("anonymous_leaderboard", mode="before")
    @classmethod
    def _coerce_anonymous(cls, v: Any) -> bool:
        return bool(v) if v is not None else False

    @field_validator("id", mode="before")
    @classmethod
    def _coerce_id(cls, v: Any) -> str:
        return str(v)

    @field_validator("created_at", "updated_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> str:
        return str(_to_iso(v))

    @field_validator("password_hash", mode="before")
    @classmethod
    def _redact_hash(cls, v: Any) -> str:
        # Never expose real password hashes over HTTP API
        return "" if v is not None else ""

    # Derived from `roles` for clients that still read the Phase 1 booleans.
    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_merchant(self) -> bool:
        return MERCHANT in self.roles

    @computed_field  # type: ignore[prop-decorator]
    @property
    def is_admin(self) -> bool:
        return ORGANIZER in self.roles


class PublicEventOut(ApiBaseModel):
    """Phase 16: the only event fields the anonymous landing page may see."""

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


class PublicEventsResponse(ApiBaseModel):
    events: list[PublicEventOut]


class EventOut(ApiBaseModel):
    id: str
    name: str
    description: str
    status: EventStatus
    min_stamp_spend_idr: int
    admin_void_pin: str = ""
    cold_bounty_multiplier: float
    hidden_bounty_bonus_idr: int
    venue_zones: list[str] = Field(default_factory=list)
    meetup_locations: list[str] = Field(default_factory=lambda: list(DEFAULT_MEETUP_LOCATIONS))
    event_date: str | None = None
    # Migration 008: public schedule & venue (ISO dates "YYYY-MM-DD").
    start_date: str | None = None
    end_date: str | None = None
    event_time: str | None = None
    venue_location: str | None = None
    started_at: str | None = None
    ended_at: str | None = None
    created_by: str | None = None
    created_at: str
    updated_at: str
    # Phase 15: the event's 3rd-party ticketing provider, for the "KYUUCON 2026
    # API" / "Custom API" badge (null = RallyPOS ticket codes only). Never secrets.
    ticketing_provider_type: str | None = None
    ticketing_enabled: bool = False

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def _coerce_plain_dates(cls, v: Any) -> Any:
        return v.isoformat() if isinstance(v, date) else v

    @field_validator("id", "created_by", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("cold_bounty_multiplier", mode="before")
    @classmethod
    def _coerce_float(cls, v: Any) -> float:
        return float(v)

    @field_validator("event_date", "started_at", "ended_at", "created_at", "updated_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class TicketUidOut(ApiBaseModel):
    id: str
    event_id: str
    uid_code: str
    role_type: UserTypeCode
    claimed_by_user_id: str | None = None
    claimed_at: str | None = None
    created_at: str

    @field_validator("id", "event_id", "claimed_by_user_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("claimed_at", "created_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class EventParticipantOut(ApiBaseModel):
    id: str
    event_id: str
    user_id: str
    qr_code: str
    actual_spent_idr: int
    leaderboard_idr: int
    streak_expires_at: str | None = None
    created_at: str
    updated_at: str
    # Phase 12 (migration 009). The raw external ticket code is never returned:
    # only its mask, plus a display snapshot of the last verified holder.
    external_ticket_masked: str | None = None
    holder_name: str | None = None
    ticket_tier: str | None = None
    last_verified_at: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _mask_external_ticket(cls, data: Any) -> Any:
        if isinstance(data, dict) and "external_ticket_code" in data:
            data = dict(data)
            raw = data.pop("external_ticket_code")
            data.setdefault("external_ticket_masked", mask_ticket_code(raw) if raw else None)
        return data

    @field_validator("id", "event_id", "user_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("streak_expires_at", "created_at", "updated_at", "last_verified_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class TenantOut(ApiBaseModel):
    """Global, persistent merchant brand (public.tenants)."""

    id: str
    owner_user_id: str
    brand_name: str
    description: str = ""
    default_stamp_image_url: str | None = None
    # Phase 10: static EMVCo QRIS string (None until set / before migration 006).
    qris_payload: str | None = None
    # Phase 11: optional Instagram / X handle or portfolio link (migration 007).
    social_handle: str | None = None
    created_at: str
    updated_at: str

    @field_validator("id", "owner_user_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("created_at", "updated_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class TenantEventOut(ApiBaseModel):
    """A brand's booth in one event (public.tenant_events) + server-computed total_buyers."""

    id: str
    tenant_id: str
    event_id: str
    booth_number: str
    stamp_image_url: str | None = None
    event_sales_idr: int
    unique_stamps_count: int
    total_buyers: int = 0
    is_cold_bounty: bool
    cold_bounty_expires_at: str | None = None
    cold_bounty_multiplier: float | None = None
    is_hidden_bounty: bool
    hidden_bounty_bonus_idr: int
    created_at: str
    updated_at: str

    @field_validator("id", "tenant_id", "event_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("cold_bounty_multiplier", mode="before")
    @classmethod
    def _coerce_float(cls, v: Any) -> float | None:
        return float(v) if v is not None else None

    @field_validator("cold_bounty_expires_at", "created_at", "updated_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class TenantItemOut(ApiBaseModel):
    """Reusable menu item of a global brand (tenant_id = tenants.id)."""

    id: str
    tenant_id: str
    item_name: str
    price_idr: int
    sort_order: int
    is_active: bool
    # Phase 6 (migration 004): optional 1:1 POS tile thumbnail.
    image_url: str | None = None
    # Phase 13 (migration 011): None = unlimited, > 0 = tracked, 0 = Sold Out.
    # Seller-private: visitor-facing responses never carry menu items at all.
    stock_qty: int | None = None
    created_at: str

    @field_validator("id", "tenant_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("created_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v)


class StampOut(ApiBaseModel):
    id: str
    event_id: str
    participant_id: str
    tenant_event_id: str | None = None
    stamp_type: StampType
    unlocked_at: str

    @field_validator("id", "event_id", "participant_id", "tenant_event_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("unlocked_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v)


class TransactionItemOut(ApiBaseModel):
    """Immutable receipt line snapshot (public.transaction_items)."""

    id: str
    transaction_id: str
    tenant_item_id: str | None = None
    item_name_snapshot: str
    unit_price_idr: int
    quantity: int
    subtotal_idr: int
    created_at: str

    @field_validator("id", "transaction_id", "tenant_item_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("created_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v)


class TransactionOut(ApiBaseModel):
    """A sale. participant_id is None for an unclaimed walk-up sale.

    The claim token itself is never part of this model: transactions reach
    every viewer allowed to see them, and the token is a bearer secret that
    only the booth's POS response (PosCheckoutResponse / RevokeClaimResponse)
    carries.
    """

    id: str
    client_tx_id: str | None = None
    event_id: str
    participant_id: str | None = None
    tenant_event_id: str
    actual_amount_idr: int
    leaderboard_amount_idr: int
    multiplier_applied: float
    hit_hidden_bounty: bool
    hidden_bounty_bonus_idr: int
    status: TransactionStatus
    is_flagged: bool
    flag_reason: str | None = None
    items: list[TransactionItemOut] = Field(default_factory=list)
    voided_at: str | None = None
    voided_by_user_id: str | None = None
    # Phase 10 walk-up claim window (None for regular sales).
    claim_expires_at: str | None = None
    claimed_at: str | None = None
    created_at: str

    @field_validator(
        "id", "event_id", "participant_id", "tenant_event_id", "voided_by_user_id", mode="before"
    )
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("multiplier_applied", mode="before")
    @classmethod
    def _coerce_float(cls, v: Any) -> float:
        return float(v)

    @field_validator("voided_at", "claim_expires_at", "claimed_at", "created_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class EventChatMessageOut(ApiBaseModel):
    id: str
    event_id: str
    sender_user_id: str
    sender_username: str
    sender_role: ChatSenderRole
    message_type: ChatMessageType
    announcement_text: str | None = None
    target_character: str | None = None
    target_location: str | None = None
    target_activity: str | None = None
    interested_user_ids: list[str] = Field(default_factory=list)
    is_pinned: bool
    # Phase 6 (migration 004) live meetup timer. Both stay None for official
    # announcements, older posts and databases without the migration.
    expires_at: str | None = None
    closed_at: str | None = None
    # Derived: active | expired | closed (see app/meetup_timers.py).
    status: MeetupStatus = "active"
    created_at: str

    @model_validator(mode="before")
    @classmethod
    def _derive_status(cls, data: Any) -> Any:
        if isinstance(data, dict) and not data.get("status"):
            return {**data, "status": meetup_status(data)}
        return data

    @field_validator("id", "event_id", "sender_user_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> Any:
        return _to_str(v)

    @field_validator("interested_user_ids", mode="before")
    @classmethod
    def _coerce_uuid_list(cls, v: Any) -> list[str]:
        return [str(x) for x in (v or [])]

    @field_validator("created_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v)

    @field_validator("expires_at", "closed_at", mode="before")
    @classmethod
    def _coerce_optional_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


# ============================================================================
# AUTHENTICATION SCHEMAS
# ============================================================================


class LoginRequest(BaseModel):
    email: str = Field(min_length=3)
    password: str = Field(min_length=1)


class RegisterRequest(BaseModel):
    email: str = Field(min_length=3)
    username: str = Field(min_length=1, max_length=200)
    password: str = Field(min_length=4)

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str) -> str:
        # Phase 14: same 2-32 char rule as PATCH /api/auth/me, trimmed.
        return normalize_display_name(v)


class DisplayNameAvailabilityResponse(BaseModel):
    """GET /api/auth/display-name-available. Never names who holds the name."""

    available: bool
    reason: str | None = None


class KyuuconSsoConfigResponse(BaseModel):
    """GET /api/auth/kyuucon/config: whether to show "Continue with KYUUCON"."""

    enabled: bool
    mode: Literal["live", "mock"]


class KyuuconCompleteRequest(BaseModel):
    """POST /api/auth/kyuucon/complete: the 1-step username onboarding."""

    model_config = ConfigDict(extra="forbid")

    onboarding_token: str = Field(min_length=20, max_length=4096)
    display_name: str = Field(min_length=1, max_length=200)

    @field_validator("display_name")
    @classmethod
    def _clean_display_name(cls, v: str) -> str:
        # Phase 14 rule (2-32 chars, trimmed), same as POST /api/auth/register.
        return normalize_display_name(v)


class KyuuconSessionRequest(BaseModel):
    """POST /api/auth/kyuucon/session: redeem the single-use login ticket."""

    model_config = ConfigDict(extra="forbid")

    login_ticket: str = Field(min_length=20, max_length=4096)


class DemoAuthRequest(BaseModel):
    preset: DemoPresetRole = "fresh_buyer"


class SwitchViewModeRequest(BaseModel):
    active_view_mode: ViewMode


class UpdateProfileRequest(BaseModel):
    """PATCH /api/auth/me. Omitted (or null) fields stay unchanged."""

    username: str | None = Field(
        default=None, validation_alias=AliasChoices("username", "display_name")
    )
    anonymous_leaderboard: bool | None = None
    # Phase 6: send a 1:1 image data URL / link to set the photo, or null / ""
    # to remove it. Omitted = unchanged (checked through model_fields_set).
    avatar_url: str | None = None

    @field_validator("username")
    @classmethod
    def _clean_username(cls, v: str | None) -> str | None:
        return None if v is None else normalize_display_name(v)

    @field_validator("avatar_url")
    @classmethod
    def _clean_avatar(cls, v: str | None) -> str | None:
        return normalize_image_url(v)

    @property
    def avatar_sent(self) -> bool:
        return "avatar_url" in self.model_fields_set

    @model_validator(mode="after")
    def _require_a_change(self) -> "UpdateProfileRequest":
        if self.username is None and self.anonymous_leaderboard is None and not self.avatar_sent:
            raise ValueError(
                "Nothing to update: send username, anonymous_leaderboard and/or avatar_url."
            )
        return self


class ChangePasswordRequest(BaseModel):
    """POST /api/auth/change-password. Strength rules live in account.validate_new_password."""

    # Generous cap: older accounts were registered without a maximum length.
    current_password: str = Field(min_length=1, max_length=1024)
    new_password: str = Field(min_length=1, max_length=NEW_PASSWORD_MAX_LENGTH)


class ChangePasswordResponse(BaseModel):
    ok: bool = True
    # Fresh session for the caller: every token issued before the change,
    # including the one that made this request, is no longer accepted.
    token: str
    # False only before migration 010 (old sessions then stay valid).
    other_sessions_signed_out: bool = True


class AuthResponse(BaseModel):
    token: str
    user: UserOut


class UserEnvelope(BaseModel):
    user: UserOut | None


class OkResponse(BaseModel):
    ok: bool = True


# ============================================================================
# EVENTS & CHECK-IN SCHEMAS
# ============================================================================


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
    """Merchant tickets register a booth (tenant_events) for the caller's brand.

    Returning merchants reuse their existing global brand + menu; `brand_name` /
    `brand_description` are only used to create a brand when they have none yet.
    `tenant_id` picks which of the caller's brands to use if they own several.
    """

    uid_code: str = Field(min_length=3)
    booth_number: str | None = Field(default=None, max_length=20)
    tenant_id: str | None = None
    brand_name: str | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("brand_name", "booth_name")
    )
    brand_description: str | None = Field(
        default=None, validation_alias=AliasChoices("brand_description", "booth_bio")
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
    # Set when the visitor checked in with an external (e.g. KYUUCON) ticket.
    ticket_verification: TicketVerificationOut | None = None


class LinkBoothRequest(BaseModel):
    uid_code: str = Field(min_length=3)
    booth_number: str | None = Field(default=None, max_length=20)
    tenant_id: str | None = None
    brand_name: str | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("brand_name", "booth_name")
    )
    brand_description: str | None = Field(
        default=None, validation_alias=AliasChoices("brand_description", "bio")
    )


SOCIAL_HANDLE_MAX_LENGTH = 120


def normalize_social_handle(raw: str | None) -> str | None:
    """Trim a social / portfolio handle; blank means "not set"."""
    value = " ".join((raw or "").split())
    if not value:
        return None
    if len(value) > SOCIAL_HANDLE_MAX_LENGTH:
        raise ValueError(f"Social / portfolio handle must be at most {SOCIAL_HANDLE_MAX_LENGTH} characters.")
    return value


class CreateTenantProfileRequest(BaseModel):
    """Phase 11: one-time, account-level Tenant brand. No event, booth or ticket.

    Booths are added per event later with POST /api/events/{event_id}/link-booth,
    which reuses this brand's menu and QRIS.
    """

    brand_name: str = Field(
        min_length=2,
        max_length=100,
        validation_alias=AliasChoices("brand_name", "booth_name"),
    )
    description: str | None = Field(
        default=None,
        max_length=500,
        validation_alias=AliasChoices("description", "brand_description", "bio"),
    )
    # Static EMVCo QRIS string; validated (TLV + CRC + Tag 59) before it is stored.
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


# ============================================================================
# BOOTH PROFILE, CATALOG & ANALYTICS SCHEMAS
# ============================================================================


class UpdateBoothProfileRequest(BaseModel):
    """Partial update of a booth and its brand. Omitted fields stay unchanged.

    brand_name / description / default_stamp_image_url update the global brand
    (shared by every event); booth_number / stamp_image_url update this event's
    booth only. Send stamp_image_url: null to drop the per-event artwork override.
    """

    brand_name: str | None = Field(
        default=None,
        min_length=2,
        max_length=100,
        validation_alias=AliasChoices("brand_name", "booth_name"),
    )
    description: str | None = None
    default_stamp_image_url: str | None = None
    booth_number: str | None = Field(default=None, min_length=1, max_length=20)
    stamp_image_url: str | None = None
    # Brand-level static EMVCo QRIS string; "" or null removes it. Validated
    # (TLV + Tag 63 CRC-16 + Tag 59) before it is stored.
    qris_payload: str | None = Field(default=None, max_length=600)
    # Brand-level social / portfolio handle; "" or null removes it (migration 007).
    social_handle: str | None = Field(default=None, max_length=200)

    @field_validator("social_handle", mode="after")
    @classmethod
    def _clean_social_handle(cls, v: str | None) -> str | None:
        return normalize_social_handle(v)


class TenantEnvelope(BaseModel):
    tenant: TenantOut


class TenantEventEnvelope(BaseModel):
    tenant_event: TenantEventOut


class BoothEnvelope(BaseModel):
    tenant: TenantOut
    tenant_event: TenantEventOut


# Phase 13: upper bound for a tracked stock count (keeps INT math far from overflow).
MAX_STOCK_QTY = 1_000_000


class CreateBoothItemRequest(BaseModel):
    item_name: str = Field(min_length=1, max_length=100)
    price_idr: int = Field(gt=0)
    sort_order: int | None = None
    is_active: bool = True
    # Phase 6: optional 1:1 tile thumbnail (data URL / link / path).
    image_url: str | None = None
    # Phase 13: None / omitted = unlimited; 0 = Sold Out; negatives are 422.
    stock_qty: int | None = Field(default=None, ge=0, le=MAX_STOCK_QTY)

    @field_validator("image_url")
    @classmethod
    def _clean_image(cls, v: str | None) -> str | None:
        return normalize_image_url(v)


class UpdateBoothItemRequest(BaseModel):
    """Omitted fields stay unchanged. Send image_url: null (or "") to remove the photo."""

    item_name: str | None = Field(default=None, min_length=1, max_length=100)
    price_idr: int | None = Field(default=None, gt=0)
    is_active: bool | None = None
    sort_order: int | None = None
    image_url: str | None = None
    # Phase 13: a number sets / restocks the count; null clears it back to
    # unlimited; omitted leaves it unchanged. Negatives are 422.
    stock_qty: int | None = Field(default=None, ge=0, le=MAX_STOCK_QTY)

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


# ============================================================================
# POS CHECKOUT & REVERSAL SCHEMAS
# ============================================================================


class CheckoutItemIn(BaseModel):
    """One keranjang line. tenant_item_id is optional (ad-hoc / custom-amount lines)."""

    tenant_item_id: str | None = Field(
        default=None, validation_alias=AliasChoices("tenant_item_id", "item_id")
    )
    item_name: str = Field(min_length=1, max_length=120)
    unit_price_idr: int = Field(ge=0, le=999_999_999)
    quantity: int = Field(gt=0, le=999)


class PosCheckoutRequest(BaseModel):
    client_tx_id: str = Field(
        validation_alias=AliasChoices("client_tx_id", "transaction_uuid"),
        min_length=4,
        max_length=128,
    )
    event_id: str
    # Legacy clients/offline queues sent the per-event booth id as tenant_id;
    # migration 001 kept those ids as tenant_events.id, so both names work.
    tenant_event_id: str = Field(validation_alias=AliasChoices("tenant_event_id", "tenant_id"))
    # Omitted / null / blank = walk-up sale: no visitor yet, the response
    # carries a single-use claim_token for the Claim Receipt QR.
    buyer_qr_code: str | None = Field(
        default=None,
        max_length=32,
        validation_alias=AliasChoices("buyer_qr_code", "visitor_code"),
    )
    # Keypad amount for sales without line items. With items, the server prices
    # every catalog line from tenant_items and computes the total itself, so
    # this value (and client unit prices for catalog lines) is never trusted.
    actual_amount_idr: int = Field(gt=0)
    items: list[CheckoutItemIn] | None = Field(
        default=None, max_length=100, validation_alias=AliasChoices("items", "item_summary")
    )


class PosCheckoutResponse(BaseModel):
    transaction: TransactionOut
    # None for a walk-up sale (no visitor until the receipt is claimed).
    participant: EventParticipantOut | None = None
    tenant_event: TenantEventOut
    unlocked_stamp: StampOut | None = None
    hidden_bounty_triggered: bool
    hidden_bounty_bonus_idr: int
    # Walk-up sales only: the Claim Receipt QR secret and when it stops working.
    claim_token: str | None = None
    claim_expires_at: str | None = None
    # Phase 13: current stock of every catalog item on this receipt, so the POS
    # flips a tile to Sold Out without reloading. Seller-only response.
    stock_items: list[TenantItemOut] = Field(default_factory=list)


class PosReverseRequest(BaseModel):
    transaction_id: str
    admin_void_pin: str | None = None


class PosReverseResponse(BaseModel):
    transaction: TransactionOut
    # None when an unclaimed walk-up sale is voided.
    participant: EventParticipantOut | None = None
    tenant_event: TenantEventOut
    reversed_stamp_id: str | None = None
    deduct_actual_idr: int
    deduct_leaderboard_idr: int
    # Phase 13: catalog items whose stock the void restored (current values).
    stock_items: list[TenantItemOut] = Field(default_factory=list)


# ============================================================================
# LEADERBOARD SCHEMAS (PRIVACY-SAFE: NO actual_spent_idr)
# ============================================================================


class LeaderboardEntryOut(ApiBaseModel):
    participant_id: str
    event_id: str
    user_id: str
    username: str
    leaderboard_idr: int
    streak_expires_at: str | None = None
    stamps_count: int
    rank_position: int
    # Phase 6: profile photo; always None for users who chose to be anonymous.
    avatar_url: str | None = None

    @field_validator("participant_id", "event_id", "user_id", mode="before")
    @classmethod
    def _coerce_uuids(cls, v: Any) -> str:
        return str(v)

    @field_validator("streak_expires_at", mode="before")
    @classmethod
    def _coerce_dates(cls, v: Any) -> Any:
        return _to_iso(v) if v is not None else None


class LeaderboardResponse(BaseModel):
    event_id: str
    entries: list[LeaderboardEntryOut]


# ============================================================================
# MEETUPS & ANNOUNCEMENTS SCHEMAS
# ============================================================================


MeetupFeedFilter = Literal["all", "active", "ended"]


class MeetupsListResponse(BaseModel):
    event_id: str
    messages: list[EventChatMessageOut]
    # Phase 6: counts over the event's looking_for posts (announcements excluded),
    # independent of the requested filter. Drives the "Meetups (N)" badge.
    active_count: int = 0
    # Phase 14: closed / expired meetups are deleted, so this is always 0. Kept
    # for older clients.
    ended_count: int = 0


class MeetupDeletedResponse(BaseModel):
    """POST /api/events/{event_id}/meetups/{meetup_id}/close (Phase 14).

    Closing permanently deletes the meetup; there is no "ended" copy left.
    """

    ok: bool = True
    deleted: bool = True
    message_id: str
    event_id: str


class CreateMeetupRequest(BaseModel):
    message_type: ChatMessageType
    announcement_text: str | None = None
    is_pinned: bool = False
    target_character: str | None = None
    target_location: str | None = None
    target_activity: str | None = None
    sender_role: ChatSenderRole | None = None
    # Phase 6 live timer for looking_for posts (ignored for announcements).
    # Omitted -> MEETUP_DURATION_DEFAULT_MINUTES.
    duration_minutes: int | None = Field(
        default=None, ge=MEETUP_DURATION_MIN_MINUTES, le=MEETUP_DURATION_MAX_MINUTES
    )

    @model_validator(mode="after")
    def validate_anti_spam_structure(self) -> "CreateMeetupRequest":
        if self.message_type == "admin_announcement":
            if not self.announcement_text or not self.announcement_text.strip():
                raise ValueError("Announcement text is required for admin_announcement.")
        else:
            if not self.target_character or not self.target_character.strip():
                raise ValueError("target_character is required for looking_for posts.")
            if not self.target_location or not self.target_location.strip():
                raise ValueError("target_location is required for looking_for posts.")
            if not self.target_activity or not self.target_activity.strip():
                raise ValueError("target_activity is required for looking_for posts.")
        return self


class MeetupMessageEnvelope(BaseModel):
    message: EventChatMessageOut


class ToggleMeetupInterestResponse(BaseModel):
    message: EventChatMessageOut
    interested: bool


# ============================================================================
# ORGANIZER COMMAND CENTER SCHEMAS
# ============================================================================


EVENT_TIME_MAX_LENGTH = 60
VENUE_LOCATION_MAX_LENGTH = 160


def _clean_optional_text(value: str | None, max_length: int, label: str) -> str | None:
    text = " ".join((value or "").split())
    if not text:
        return None
    if len(text) > max_length:
        raise ValueError(f"{label} must be at most {max_length} characters.")
    return text


class EventScheduleFields(BaseModel):
    """Migration 008 schedule & venue. Blank text means "not set".

    end_date is optional (single-day events) but needs a start_date on or
    before it.
    """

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
        return _clean_optional_text(v, EVENT_TIME_MAX_LENGTH, "Event time")

    @field_validator("venue_location", mode="after")
    @classmethod
    def _clean_venue_location(cls, v: str | None) -> str | None:
        return _clean_optional_text(v, VENUE_LOCATION_MAX_LENGTH, "Location / venue")


def check_event_date_range(start: date | None, end: date | None) -> None:
    if end is not None and start is None:
        raise ValueError("Add a start date before the end date.")
    if start is not None and end is not None and end < start:
        raise ValueError("End date cannot be before the start date.")


class CreateEventRequest(EventScheduleFields):
    name: str = Field(min_length=2, max_length=120)
    description: str = ""
    min_stamp_spend_idr: int = Field(ge=0)
    admin_void_pin: str = Field(min_length=4, max_length=32)
    cold_bounty_multiplier: float = Field(default=1.5, ge=1.0)
    hidden_bounty_bonus_idr: int = Field(default=25000, ge=0)
    venue_zones: list[str] | None = None
    meetup_locations: list[str] = Field(default_factory=lambda: list(DEFAULT_MEETUP_LOCATIONS))
    # Phase 15: optional 3rd-party ticketing API, saved with the event in one
    # transaction (same validation as PUT .../ticketing-config). null = RallyPOS
    # ticket codes only.
    ticketing_verification: "TicketingConfigIn | None" = None

    @field_validator("meetup_locations")
    @classmethod
    def _clean_meetup_locations(cls, v: list[str]) -> list[str]:
        return normalize_meetup_locations(v)

    @model_validator(mode="after")
    def _check_dates(self) -> "CreateEventRequest":
        # Single-day: an end date equal to the start date is stored as NULL.
        check_event_date_range(self.start_date, self.end_date)
        if self.end_date is not None and self.end_date == self.start_date:
            self.end_date = None
        return self


class UpdateEventRequest(EventScheduleFields):
    """Partial update: omitted fields leave the stored value unchanged.

    meetup_locations: null is ignored. Schedule fields (start_date, end_date,
    event_time, venue_location) are written only when sent; null / "" clears.
    """

    meetup_locations: list[str] | None = None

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
    uid_code: str = Field(min_length=3, max_length=64)
    role_type: TicketRoleType


class CreateEventTicketsRequest(BaseModel):
    mode: Literal["generate", "import"]
    role_type: TicketRoleType | None = None
    count: int | None = Field(default=10, ge=1, le=50)
    tickets: list[TicketImportItem] | None = None

    @model_validator(mode="after")
    def validate_mode_fields(self) -> "CreateEventTicketsRequest":
        if self.mode == "generate" and not self.role_type:
            raise ValueError("role_type is required when mode='generate'.")
        if self.mode == "import" and (not self.tickets or len(self.tickets) == 0):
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


# ============================================================================
# ORGANIZER MASTER DUAL-IDR LEDGER (keyset-paginated)
# ============================================================================

LedgerStatusFilter = Literal["all", "completed", "voided", "flagged"]


class LedgerEntryOut(BaseModel):
    """One ledger row: the transaction plus the labels the /admin table shows.

    Unclaimed walk-up sales have no visitor: visitor_username is "Walk-Up",
    visitor_qr is "Unclaimed" and is_walk_up is True.
    """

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


# ============================================================================
# WALK-UP CLAIM RECEIPTS (PHASE 10)
# ============================================================================


class ClaimOrderRequest(BaseModel):
    # Any malformed value simply matches no order (404), never a 422.
    claim_token: str = Field(min_length=1, max_length=128)


class ClaimOrderResponse(BaseModel):
    """A claimed walk-up receipt, as the visitor who claimed it sees it."""

    transaction: TransactionOut
    participant: EventParticipantOut
    event_id: str
    event_name: str
    tenant_event_id: str
    booth_number: str
    brand_name: str
    unlocked_stamp: StampOut | None = None
    # True when the visitor already owned a stamp for this booth.
    already_had_stamp: bool = False
    stamp_min_spend_idr: int
    hidden_bounty_triggered: bool = False
    hidden_bounty_bonus_idr: int = 0
    # False when the same visitor re-opens a receipt they already claimed.
    newly_claimed: bool = True
    # Phase 12: the fresh external-ticket lookup done before the claim.
    ticket_verification: TicketVerificationOut | None = None


class RevokeClaimResponse(BaseModel):
    """The order is a walk-up sale again, with a fresh 3-minute claim token."""

    transaction: TransactionOut
    tenant_event: TenantEventOut
    claim_token: str
    claim_expires_at: str
    # The visitor whose claim was removed (balances already reduced), if any.
    participant: EventParticipantOut | None = None
    reversed_stamp_id: str | None = None


# ============================================================================
# PHASE 12: 3RD-PARTY TICKET HOLDER VERIFICATION (migration 009)
# ============================================================================
TicketingProviderType = Literal["kyuucon_2026", "custom_rest", "mock"]
TicketingFailurePolicy = Literal["strict", "fail_open_if_checked_in"]

_EXTERNAL_EVENT_ID_RE = r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$"
_SCOPE_RE = r"^[A-Za-z][A-Za-z0-9_.]{0,63}$"


class TicketVerificationOut(BaseModel):
    """What a cashier / visitor sees about one fresh ticket lookup."""

    enabled: bool = True
    allowed: bool
    valid: bool
    status: str
    ticket_status: str | None = None
    holder_assigned: bool = False
    holder_name: str | None = None
    ticket_tier: str | None = None
    external_event_id: str | None = None
    external_event_title: str | None = None
    check_in_scanned: bool | None = None
    warning_message: str | None = None
    # User-facing reason when not allowed (same text the 403/503 would carry).
    message: str | None = None
    ticket_code_masked: str | None = None
    checked_at: str


class ParticipantLookupResponse(BaseModel):
    participant: EventParticipantOut
    username: str
    # None when the event does not verify tickets.
    ticket_verification: TicketVerificationOut | None = None


class EventTicketingStatusOut(BaseModel):
    event_id: str
    enabled: bool
    provider_type: TicketingProviderType | None = None
    provider_label: str | None = None


class TicketingConfigOut(BaseModel):
    """Organizer view of an event's ticketing config. Never includes secrets."""

    event_id: str
    enabled: bool
    provider_type: TicketingProviderType
    endpoint_url: str
    has_api_key: bool
    api_key_hint: str | None = None
    api_key_source: Literal["stored", "env", "none"] = "none"
    secret_env_key: str | None = None
    has_signing_secret: bool
    hmac_enabled: bool
    accepted_event_ids: list[str]
    requested_fields: list[str] | None = None
    custom_adapter_config: dict[str, Any] | None = None
    timeout_ms: int
    failure_policy: TicketingFailurePolicy
    locked_until: str | None = None
    updated_at: str | None = None
    secret_store_configured: bool = True


class TicketingConfigIn(BaseModel):
    """PUT body. Secrets are write-only: omit (null) to keep the saved one,
    send a value to replace it, or set clear_* to remove it."""

    model_config = ConfigDict(extra="forbid")

    enabled: bool = False
    provider_type: TicketingProviderType = "kyuucon_2026"
    endpoint_url: str = Field(default="", max_length=2048)
    api_key: str | None = Field(default=None, max_length=512)
    clear_api_key: bool = False
    secret_env_key: str | None = Field(default=None, max_length=64)
    signing_secret: str | None = Field(default=None, max_length=512)
    clear_signing_secret: bool = False
    hmac_enabled: bool = False
    accepted_event_ids: list[str] = Field(default_factory=list, max_length=20)
    requested_fields: list[str] | None = Field(default=None, max_length=12)
    custom_adapter_config: dict[str, Any] | None = None
    timeout_ms: int = Field(default=2500, ge=500, le=10000)
    failure_policy: TicketingFailurePolicy = "strict"

    @field_validator("api_key", "signing_secret", mode="before")
    @classmethod
    def _blank_secret_is_keep(cls, v: Any) -> Any:
        if isinstance(v, str):
            v = v.strip()
            if not v:
                return None
            if any(ord(c) < 32 for c in v):
                raise ValueError("Secrets must not contain control characters.")
        return v

    @field_validator("accepted_event_ids", mode="before")
    @classmethod
    def _event_ids(cls, v: Any) -> Any:
        if not isinstance(v, list):
            return v
        import re

        out: list[str] = []
        for item in v:
            clean = str(item).strip()
            if not clean:
                continue
            if not re.fullmatch(_EXTERNAL_EVENT_ID_RE, clean):
                raise ValueError(f"Accepted pass id '{clean[:40]}' may only use letters, digits and . _ : -")
            if clean not in out:
                out.append(clean)
        return out

    @field_validator("requested_fields", mode="before")
    @classmethod
    def _scopes(cls, v: Any) -> Any:
        if v is None:
            return None
        if not isinstance(v, list):
            return v
        import re

        out: list[str] = []
        for item in v:
            clean = str(item).strip()
            if not clean:
                continue
            if not re.fullmatch(_SCOPE_RE, clean):
                raise ValueError(f"Requested scope '{clean[:40]}' is not a valid field name.")
            if clean not in out:
                out.append(clean)
        if len(out) > 12:
            raise ValueError("Request at most 12 scopes.")
        return out or None


class TicketingTestRequest(BaseModel):
    ticket_code: str = Field(min_length=1, max_length=128)
    # Unsaved form values to test instead of the saved config (secrets that
    # are omitted fall back to the saved ones).
    config: TicketingConfigIn | None = None


class TicketingPresaveTestRequest(BaseModel):
    """Phase 15: test a ticketing config before its event exists (Create New Event)."""

    ticket_code: str = Field(min_length=1, max_length=128)
    config: TicketingConfigIn


class TicketingTestResponse(BaseModel):
    valid: bool
    allowed: bool
    status: str
    ticket_status: str | None = None
    holder_assigned: bool = False
    holder_name: str | None = None
    holder_pairwise_id: str | None = None
    ticket_tier: str | None = None
    external_event_id: str | None = None
    external_event_title: str | None = None
    check_in_scanned: bool | None = None
    http_status: int | None = None
    latency_ms: int
    upstream_request_id: str | None = None
    rate_limit_remaining: int | None = None
    daily_quota_remaining: int | None = None
    warning_message: str | None = None
    ticket_code_masked: str
    locked_until: str | None = None
    provider_type: TicketingProviderType
    tested_saved_config: bool


class TicketingLogOut(ApiBaseModel):
    id: str
    event_id: str
    participant_id: str | None = None
    trigger_source: str
    ticket_code_masked: str
    result_status: str
    allowed: bool
    http_status: int | None = None
    upstream_request_id: str | None = None
    rate_limit_remaining: int | None = None
    daily_quota_remaining: int | None = None
    latency_ms: int
    created_at: str

    @field_validator("id", "event_id", "participant_id", mode="before")
    @classmethod
    def _uuids(cls, v: Any) -> Any:
        return _to_str(v) if v is not None else None

    @field_validator("created_at", mode="before")
    @classmethod
    def _dates(cls, v: Any) -> Any:
        return _to_iso(v)


class TicketingLogsResponse(BaseModel):
    logs: list[TicketingLogOut]


# Forward reference: CreateEventRequest.ticketing_verification (Phase 15).
CreateEventRequest.model_rebuild()
