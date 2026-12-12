"""Shared types for 3rd-party ticket holder verification (Phase 12)."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Literal

ProviderType = Literal["kyuucon_2026", "custom_rest", "mock"]
FailurePolicy = Literal["strict", "fail_open_if_checked_in"]
TriggerSource = Literal["pos_pass_scan", "claim_receipt_qr", "admin_test", "event_check_in"]
ResultStatus = Literal[
    "VALID",
    "UNPAID",
    "INACTIVE",
    "NOT_FOUND",
    "PASS_MISMATCH",
    "TEMP_LOCKED",
    "UPSTREAM_ERROR",
]
TicketStatus = Literal["PAID", "UNPAID", "INACTIVE"]

PROVIDER_TYPES: tuple[str, ...] = ("kyuucon_2026", "custom_rest", "mock")
FAILURE_POLICIES: tuple[str, ...] = ("strict", "fail_open_if_checked_in")
TRIGGER_SOURCES: tuple[str, ...] = ("pos_pass_scan", "claim_receipt_qr", "admin_test", "event_check_in")

KYUUCON_DEFAULT_ENDPOINT = "https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup"
DEFAULT_TIMEOUT_MS = 2500
MIN_TIMEOUT_MS = 500
MAX_TIMEOUT_MS = 10000

# The ticket itself was rejected: block the pass / claim (HTTP 403).
REJECTED_STATUSES = frozenset({"UNPAID", "INACTIVE", "NOT_FOUND", "PASS_MISMATCH"})
# The provider could not answer: failure_policy decides (HTTP 503 under strict).
UNAVAILABLE_STATUSES = frozenset({"TEMP_LOCKED", "UPSTREAM_ERROR"})


@dataclass(frozen=True)
class TicketVerificationResult:
    """One normalized lookup result, whatever the provider.

    Never carries the raw ticket code or any credential, so it is always safe
    to log, store or return to the organizer.
    """

    valid: bool
    status: ResultStatus
    ticket_status: TicketStatus | None = None
    holder_assigned: bool = False
    holder_name: str | None = None
    holder_pairwise_id: str | None = None
    ticket_tier: str | None = None
    external_event_id: str | None = None
    external_event_title: str | None = None
    check_in_scanned: bool | None = None
    upstream_request_id: str | None = None
    rate_limit_remaining: int | None = None
    daily_quota_remaining: int | None = None
    warning_message: str | None = None
    # Transport details (not part of the holder-facing model).
    http_status: int | None = None
    latency_ms: int = 0
    retry_after_seconds: int | None = None
    upstream_error_code: str | None = None
    attempts: int = 0

    def with_updates(self, **changes: Any) -> "TicketVerificationResult":
        return replace(self, **changes)


@dataclass(frozen=True)
class TicketingConfig:
    """An event's verification settings with secrets already decrypted.

    `api_key` / `signing_secret` are excluded from repr so a stray log line or
    traceback can never print them.
    """

    event_id: str
    enabled: bool = False
    provider_type: ProviderType = "kyuucon_2026"
    endpoint_url: str = KYUUCON_DEFAULT_ENDPOINT
    api_key: str | None = field(default=None, repr=False)
    signing_secret: str | None = field(default=None, repr=False)
    hmac_enabled: bool = False
    accepted_event_ids: tuple[str, ...] = ()
    requested_fields: tuple[str, ...] = ()
    custom_adapter_config: dict[str, Any] | None = None
    timeout_ms: int = DEFAULT_TIMEOUT_MS
    failure_policy: FailurePolicy = "strict"
    locked_until: datetime | None = None


@dataclass(frozen=True)
class VerificationOutcome:
    """A lookup plus the decision taken on it (failure_policy applied)."""

    result: TicketVerificationResult
    allowed: bool
    ticket_code_masked: str
    log_id: str | None = None
    locked_until: datetime | None = None

    @property
    def status(self) -> str:
        return self.result.status


class TicketingConfigError(ValueError):
    """An organizer-supplied setting is invalid (URL, adapter mapping, ...)."""
