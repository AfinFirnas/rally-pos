"""Config-driven adapter for any other REST ticketing API.

The organizer describes the call in `custom_adapter_config` (JSON):

    {
      "method": "POST",                                   // or "GET"
      "url_template": "https://tickets.example.com/v2/check?code={ticket_code}",
      "headers": {"X-Api-Key": "{api_key}"},              // {api_key} only here
      "body_template": {"code": "{ticket_code}"},         // POST only
      "response_mapping": {                               // safe dot-paths
        "valid": "result.ok",
        "ticket_status": "result.status",
        "holder_name": "result.attendee.name",
        "event_id": "result.pass.id",
        "event_title": "result.pass.name"
      },
      "status_rules": {"paid_values": ["PAID"], "unpaid_values": ["PENDING"]}
    }

Placeholders are plain string substitutions ({ticket_code}, {event_id},
{api_key}): no format(), no eval. The host can never come from a
placeholder, the URL passes the SSRF guard before every call, and the
response is read through the dot-path extractor only.
"""

from __future__ import annotations

import json
from typing import Any, Literal
from urllib.parse import quote, urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..dotpath import extract, validate_dot_path
from ..models import TicketingConfig, TicketVerificationResult
from ..ssrf import Resolver, ensure_public_url
from .base import apply_pass_filter, quota_fields, rejected_locally, send_with_retry, upstream_failure
from .kyuucon import INVALID_FORMAT_MESSAGE, MAX_BODY_BYTES, preflight_ticket_code

PLACEHOLDERS = ("{ticket_code}", "{event_id}", "{api_key}")
_FORBIDDEN_HEADERS = {"host", "content-length", "transfer-encoding", "connection", "cookie"}
_TRUTHY = {"true", "1", "yes", "y", "valid", "ok"}


def _check_placeholders(text: str, allowed: tuple[str, ...], where: str) -> None:
    scrubbed = text
    for token in allowed:
        scrubbed = scrubbed.replace(token, "")
    if "{" in scrubbed or "}" in scrubbed:
        raise ValueError(f"{where} may only use the placeholders {', '.join(allowed)}.")


def _strings(value: Any) -> list[str]:
    """Every string key and value inside a JSON template."""
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [s for item in value for s in _strings(item)]
    if isinstance(value, dict):
        return [s for k, v in value.items() for s in (str(k), *_strings(v))]
    return []


class ResponseMapping(BaseModel):
    model_config = ConfigDict(extra="forbid")

    valid: str | None = None
    ticket_status: str | None = None
    holder_assigned: str | None = None
    holder_name: str | None = None
    holder_pairwise_id: str | None = None
    event_id: str | None = None
    event_title: str | None = None
    ticket_tier: str | None = None
    check_in_scanned: str | None = None
    request_id: str | None = None

    @field_validator("*", mode="before")
    @classmethod
    def _paths(cls, value: Any) -> Any:
        if value is None or (isinstance(value, str) and not value.strip()):
            return None
        if not isinstance(value, str):
            raise ValueError("Response mapping values must be dot-path strings.")
        return validate_dot_path(value)

    @model_validator(mode="after")
    def _needs_decision(self) -> "ResponseMapping":
        if not self.valid and not self.ticket_status:
            raise ValueError("Map at least 'valid' or 'ticket_status' so a ticket can be judged.")
        return self


def _upper_list(values: list[str]) -> list[str]:
    return [v.strip().upper() for v in values if isinstance(v, str) and v.strip()][:20]


class StatusRules(BaseModel):
    model_config = ConfigDict(extra="forbid")

    paid_values: list[str] = Field(default_factory=lambda: ["PAID", "VALID", "ACTIVE"])
    unpaid_values: list[str] = Field(default_factory=lambda: ["UNPAID", "PENDING", "AWAITING_PAYMENT"])
    inactive_values: list[str] = Field(
        default_factory=lambda: ["INACTIVE", "CANCELLED", "CANCELED", "REFUNDED", "VOID", "EXPIRED"]
    )
    not_found_http_statuses: list[int] = Field(default_factory=lambda: [404])

    @field_validator("paid_values", "unpaid_values", "inactive_values")
    @classmethod
    def _norm(cls, value: list[str]) -> list[str]:
        return _upper_list(value)

    @field_validator("not_found_http_statuses")
    @classmethod
    def _statuses(cls, value: list[int]) -> list[int]:
        if any(not (400 <= v <= 499) or v == 429 for v in value):
            raise ValueError("not_found_http_statuses must be 4xx codes (not 429).")
        return value[:10]


class CustomAdapterSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    method: Literal["GET", "POST"] = "POST"
    url_template: str | None = Field(default=None, max_length=2048)
    headers: dict[str, str] = Field(default_factory=dict)
    body_template: dict[str, Any] | None = None
    response_mapping: ResponseMapping
    status_rules: StatusRules = Field(default_factory=StatusRules)

    @field_validator("url_template")
    @classmethod
    def _url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        clean = value.strip()
        _check_placeholders(clean, ("{ticket_code}", "{event_id}"), "url_template")
        if "{" in urlsplit(clean).netloc:
            raise ValueError("url_template placeholders may only appear in the path or query, never the host.")
        return clean

    @field_validator("headers")
    @classmethod
    def _headers(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > 12:
            raise ValueError("At most 12 custom headers.")
        out: dict[str, str] = {}
        for name, raw in value.items():
            if not isinstance(name, str) or not name or len(name) > 64 or not all(
                c.isalnum() or c == "-" for c in name
            ):
                raise ValueError(f"Invalid header name '{name}'.")
            if name.lower() in _FORBIDDEN_HEADERS:
                raise ValueError(f"Header '{name}' cannot be overridden.")
            if not isinstance(raw, str) or len(raw) > 512 or "\r" in raw or "\n" in raw:
                raise ValueError(f"Invalid value for header '{name}'.")
            _check_placeholders(raw, ("{api_key}", "{event_id}"), f"Header '{name}'")
            out[name] = raw
        return out

    @field_validator("body_template")
    @classmethod
    def _body(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is None:
            return None
        if len(json.dumps(value)) > 2048:
            raise ValueError("body_template is too large (max 2 KB).")
        for text in _strings(value):
            if "{api_key}" in text:
                raise ValueError("Put {api_key} in a header, not the request body.")
            _check_placeholders(text, ("{ticket_code}", "{event_id}"), "body_template")
        return value


def parse_custom_adapter_config(raw: dict[str, Any] | None) -> CustomAdapterSpec:
    if not raw:
        raise ValueError("Custom REST needs an adapter configuration (response mapping).")
    return CustomAdapterSpec.model_validate(raw)


def _render(value: Any, subs: dict[str, str]) -> Any:
    if isinstance(value, str):
        for token, replacement in subs.items():
            value = value.replace(token, replacement)
        return value
    if isinstance(value, list):
        return [_render(v, subs) for v in value]
    if isinstance(value, dict):
        return {k: _render(v, subs) for k, v in value.items()}
    return value


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return isinstance(value, str) and value.strip().lower() in _TRUTHY


def _text(value: Any, limit: int = 160) -> str | None:
    if isinstance(value, (str, int)) and not isinstance(value, bool) and str(value).strip():
        return str(value).strip()[:limit]
    return None


class CustomRestAdapter:
    provider_label = "Custom ticketing API"

    def __init__(self, config: TicketingConfig, *, resolver: Resolver | None = None) -> None:
        self.config = config
        self.spec = parse_custom_adapter_config(config.custom_adapter_config)
        self._resolver = resolver

    def _event_id(self) -> str:
        return self.config.accepted_event_ids[0] if len(self.config.accepted_event_ids) == 1 else ""

    def render_url(self, code: str) -> str:
        template = self.spec.url_template or self.config.endpoint_url.strip()
        return template.replace("{ticket_code}", quote(code, safe="")).replace(
            "{event_id}", quote(self._event_id(), safe="")
        )

    def render_headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        uses_key = any("{api_key}" in v for v in self.spec.headers.values())
        for name, template in self.spec.headers.items():
            headers[name] = template.replace("{api_key}", self.config.api_key or "").replace(
                "{event_id}", self._event_id()
            )
        if self.config.api_key and not uses_key:
            headers["Authorization"] = f"Bearer {self.config.api_key}"
        return headers

    def render_body(self, code: str) -> bytes | None:
        if self.spec.method != "POST":
            return None
        template = self.spec.body_template or {"ticketCode": "{ticket_code}"}
        raw = json.dumps(
            _render(template, {"{ticket_code}": code, "{event_id}": self._event_id()}),
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        if len(raw) > MAX_BODY_BYTES:
            raise ValueError("Custom lookup body exceeds 4 KB.")
        return raw

    async def lookup(self, client: httpx.AsyncClient, ticket_code: str) -> TicketVerificationResult:
        code = preflight_ticket_code(ticket_code)
        if code is None:
            return rejected_locally(INVALID_FORMAT_MESSAGE)
        url = self.render_url(code)
        await ensure_public_url(url, require_https=False, resolver=self._resolver)
        body = self.render_body(code)
        headers = self.render_headers()
        if body is not None:
            headers["Content-Type"] = "application/json"

        def build(timeout_s: float) -> httpx.Request:
            return client.build_request(
                self.spec.method, url, content=body, headers=headers, timeout=httpx.Timeout(timeout_s)
            )

        resp = await send_with_retry(client, build, timeout_ms=self.config.timeout_ms)
        rules = self.spec.status_rules
        if resp.status_code in rules.not_found_http_statuses and resp.status_code != 404:
            return TicketVerificationResult(
                valid=False, status="NOT_FOUND", warning_message="Ticket code not found.", **quota_fields(resp)
            )
        failure = upstream_failure(resp, self.provider_label)
        if failure is not None:
            return failure
        return self._parse(resp)

    def _parse(self, resp: Any) -> TicketVerificationResult:
        base = quota_fields(resp)
        doc = resp.body
        if doc is None:
            return TicketVerificationResult(
                valid=False,
                status="UPSTREAM_ERROR",
                warning_message=f"{self.provider_label} returned an unreadable response.",
                **base,
            )
        m = self.spec.response_mapping
        rules = self.spec.status_rules
        if m.request_id and not base["upstream_request_id"]:
            base["upstream_request_id"] = _text(extract(doc, m.request_id), 128)
        raw_status = _text(extract(doc, m.ticket_status), 40) if m.ticket_status else None
        status_up = raw_status.upper() if raw_status else None
        event_title = _text(extract(doc, m.event_title))
        common = {
            "external_event_id": _text(extract(doc, m.event_id), 120),
            "external_event_title": event_title,
            "ticket_tier": _text(extract(doc, m.ticket_tier)) or event_title,
            **base,
        }
        if status_up and status_up in rules.unpaid_values:
            return TicketVerificationResult(
                valid=False, status="UNPAID", ticket_status="UNPAID", warning_message="Ticket has not been paid yet.", **common
            )
        if status_up and status_up in rules.inactive_values:
            return TicketVerificationResult(
                valid=False, status="INACTIVE", ticket_status="INACTIVE", warning_message="Ticket is no longer active.", **common
            )
        valid_ok = _truthy(extract(doc, m.valid)) if m.valid else True
        status_ok = (status_up in rules.paid_values) if m.ticket_status else True
        if not (valid_ok and status_ok):
            return TicketVerificationResult(
                valid=False, status="NOT_FOUND", warning_message="Ticket is not valid.", **common
            )
        holder_name = _text(extract(doc, m.holder_name), 120)
        assigned = _truthy(extract(doc, m.holder_assigned)) if m.holder_assigned else holder_name is not None
        scanned_raw = extract(doc, m.check_in_scanned) if m.check_in_scanned else None
        result = TicketVerificationResult(
            valid=True,
            status="VALID",
            ticket_status="PAID",
            holder_assigned=assigned,
            holder_name=holder_name if assigned else None,
            holder_pairwise_id=_text(extract(doc, m.holder_pairwise_id), 120) if assigned else None,
            check_in_scanned=scanned_raw if isinstance(scanned_raw, bool) else None,
            warning_message=None if assigned else "Ticket is paid but no holder name is assigned yet.",
            **common,
        )
        return apply_pass_filter(result, self.config.accepted_event_ids)
