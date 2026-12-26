from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .common import ApiBaseModel, IsoDatetime, OptionalStrUUID, StrUUID
from .domain import EventParticipantOut

TicketingProviderType = Literal["kyuucon_2026", "custom_rest", "mock"]
TicketingFailurePolicy = Literal["strict", "fail_open_if_checked_in"]

_EXTERNAL_EVENT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
_SCOPE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.]{0,63}$")
_MAX_REQUESTED_SCOPES = 12


def _validate_string_list(
    values: list[Any],
    pattern: re.Pattern[str],
    error_template: str,
) -> list[str]:
    cleaned: list[str] = []
    for item in values:
        token = str(item).strip()
        if not token:
            continue
        if not pattern.fullmatch(token):
            raise ValueError(error_template.format(token=token[:40]))
        if token not in cleaned:
            cleaned.append(token)
    return cleaned


class TicketVerificationOut(BaseModel):
    """Fresh third-party ticket lookup result shown to cashiers and visitors."""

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
    message: str | None = None
    ticket_code_masked: str | None = None
    checked_at: str


class ParticipantLookupResponse(BaseModel):
    """A scanned visitor. participant is None for a User QR whose owner has not
    joined this open event yet: joins_on_sale, the first sale creates the pass."""

    participant: EventParticipantOut | None = None
    username: str
    joins_on_sale: bool = False
    ticket_verification: TicketVerificationOut | None = None


class VisitorSearchHit(BaseModel):
    participant: EventParticipantOut
    username: str


class VisitorSearchResponse(BaseModel):
    """GET /api/events/{event_id}/participants/search: the closest matches."""

    results: list[VisitorSearchHit]


class EventTicketingStatusOut(BaseModel):
    event_id: str
    enabled: bool
    provider_type: TicketingProviderType | None = None
    provider_label: str | None = None


class TicketingConfigOut(BaseModel):
    """Organizer view of an event's ticketing config (never exposes secrets)."""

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
    """PUT body. Secrets are write-only: omit to keep, send value to replace, or set clear_*."""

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
    requested_fields: list[str] | None = Field(default=None, max_length=_MAX_REQUESTED_SCOPES)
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
            if any(ord(char) < 32 for char in v):
                raise ValueError("Secrets must not contain control characters.")
        return v

    @field_validator("accepted_event_ids", mode="before")
    @classmethod
    def _event_ids(cls, v: Any) -> Any:
        if not isinstance(v, list):
            return v
        return _validate_string_list(
            v,
            _EXTERNAL_EVENT_ID_RE,
            "Accepted pass id '{token}' may only use letters, digits and . _ : -",
        )

    @field_validator("requested_fields", mode="before")
    @classmethod
    def _scopes(cls, v: Any) -> Any:
        if v is None or not isinstance(v, list):
            return v
        cleaned = _validate_string_list(
            v,
            _SCOPE_RE,
            "Requested scope '{token}' is not a valid field name.",
        )
        if len(cleaned) > _MAX_REQUESTED_SCOPES:
            raise ValueError(f"Request at most {_MAX_REQUESTED_SCOPES} scopes.")
        return cleaned or None


class TicketingTestRequest(BaseModel):
    ticket_code: str = Field(min_length=1, max_length=128)
    config: TicketingConfigIn | None = None


class TicketingPresaveTestRequest(BaseModel):
    """Test a ticketing config before its event exists (Create New Event)."""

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
    id: StrUUID
    event_id: StrUUID
    participant_id: OptionalStrUUID = None
    trigger_source: str
    ticket_code_masked: str
    result_status: str
    allowed: bool
    http_status: int | None = None
    upstream_request_id: str | None = None
    rate_limit_remaining: int | None = None
    daily_quota_remaining: int | None = None
    latency_ms: int
    created_at: IsoDatetime


class TicketingLogsResponse(BaseModel):
    logs: list[TicketingLogOut]