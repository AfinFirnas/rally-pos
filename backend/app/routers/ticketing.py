"""Phase 12: 3rd-party ticket holder verification endpoints (migration 009).

Public / booth:
  GET  /api/events/{event_id}/ticketing                 is verification on? (no secrets)
  GET  /api/events/{event_id}/participants/lookup?code= POS pass scan: the visitor
                                                        plus a FRESH ticket lookup

Organizer:
  GET  /api/admin/events/{event_id}/ticketing-config    config, secrets masked
  PUT  /api/admin/events/{event_id}/ticketing-config    save (SSRF-checked, secrets encrypted)
  POST /api/admin/events/{event_id}/ticketing-config/test   live lookup preview
  GET  /api/admin/events/{event_id}/ticketing-config/logs   latest 20 masked logs
  POST /api/admin/ticketing-config/test                 Phase 15: test an unsaved config
                                                        before its event exists
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, status
from psycopg import Connection, errors as pg_errors

from ..database import get_db
from ..roles import is_organizer
from ..schemas import (
    EventParticipantOut,
    EventTicketingStatusOut,
    ParticipantLookupResponse,
    TicketingConfigIn,
    TicketingConfigOut,
    TicketingLogOut,
    TicketingPresaveTestRequest,
    TicketingLogsResponse,
    TicketingTestRequest,
    TicketingTestResponse,
    TicketVerificationOut,
)
from ..security import require_booth, require_organizer
from ..services.ticketing import (
    MIGRATION_009_MISSING,
    TICKET_NOT_LINKED_MESSAGE,
    TicketingConfigError,
    VerificationOutcome,
    load_enabled_config,
    outcome_message,
    verification_service,
)
from ..services.ticketing.adapters import parse_custom_adapter_config
from ..services.ticketing.crypto import (
    SecretDecryptError,
    SecretStoreUnavailable,
    decrypt_secret,
    encrypt_secret,
    is_secret_store_configured,
    read_env_secret,
    validate_secret_env_key,
)
from ..services.ticketing.http import run_with_client
from ..services.ticketing.models import KYUUCON_DEFAULT_ENDPOINT, TicketingConfig
from ..services.ticketing.redaction import mask_ticket_code, secret_hint
from ..services.ticketing.service import (
    TicketingMigrationMissing,
    default_config_row,
    fetch_config_row,
    jsonb,
    recent_logs,
    row_to_config,
)
from ..services.ticketing.ssrf import ensure_public_url

events_router = APIRouter(prefix="/api/events", tags=["ticketing"])
admin_router = APIRouter(prefix="/api/admin", tags=["ticketing-admin"])

PROVIDER_LABELS = {
    "kyuucon_2026": "KYUUCON 2026",
    "custom_rest": "Custom REST API",
    "mock": "Mock / Demo",
}
PARTICIPANT_NOT_FOUND = 'Visitor QR "{code}" is not registered in this event.'


def _iso(value: Any) -> str | None:
    return value.isoformat() if isinstance(value, datetime) else (str(value) if value else None)


def _migration_missing() -> HTTPException:
    return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=MIGRATION_009_MISSING)


def _event_or_404(cur: Any, event_id: str) -> dict[str, Any]:
    try:
        event_uuid = str(uuid.UUID(event_id))
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.") from exc
    cur.execute("SELECT * FROM public.events WHERE id = %s", (event_uuid,))
    event = cur.fetchone()
    if not event:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Event not found.")
    return event


def verification_out(outcome: VerificationOutcome) -> TicketVerificationOut:
    r = outcome.result
    return TicketVerificationOut(
        enabled=True,
        allowed=outcome.allowed,
        valid=r.valid,
        status=r.status,
        ticket_status=r.ticket_status,
        holder_assigned=r.holder_assigned,
        holder_name=r.holder_name,
        ticket_tier=r.ticket_tier,
        external_event_id=r.external_event_id,
        external_event_title=r.external_event_title,
        check_in_scanned=r.check_in_scanned,
        warning_message=r.warning_message,
        message=None if outcome.allowed else outcome_message(outcome),
        ticket_code_masked=outcome.ticket_code_masked,
        checked_at=datetime.now(timezone.utc).isoformat(),
    )


def not_linked_verification() -> TicketVerificationOut:
    return TicketVerificationOut(
        enabled=True,
        allowed=False,
        valid=False,
        status="NOT_FOUND",
        message=TICKET_NOT_LINKED_MESSAGE,
        checked_at=datetime.now(timezone.utc).isoformat(),
    )


def verify_participant_pass(
    participant: dict[str, Any],
    *,
    event_id: str,
    trigger_source: str,
    config: TicketingConfig | None = None,
    conn: Connection[dict[str, Any]] | None = None,
) -> tuple[TicketVerificationOut | None, VerificationOutcome | None]:
    """Fresh lookup of the external ticket a pass was checked in with.

    (None, None) when the event does not verify tickets.
    """
    config = config or load_enabled_config(event_id, conn)
    if config is None:
        return None, None
    code = participant.get("external_ticket_code")
    if not code:
        return not_linked_verification(), None
    outcome = verification_service.verify_ticket_holder(
        event_id=event_id,
        ticket_code=str(code),
        trigger_source=trigger_source,
        participant=participant,
        config=config,
    )
    return verification_out(outcome), outcome


# ----------------------------------------------------------------------------
# Public / booth endpoints
# ----------------------------------------------------------------------------
@events_router.get("/{event_id}/ticketing", response_model=EventTicketingStatusOut)
def get_event_ticketing_status(
    event_id: str,
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> EventTicketingStatusOut:
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                row = fetch_config_row(cur, str(event["id"]))
    except TicketingMigrationMissing:
        row = None
    enabled = bool(row and row["enabled"])
    provider = row["provider_type"] if enabled and row else None
    return EventTicketingStatusOut(
        event_id=str(event["id"]),
        enabled=enabled,
        provider_type=provider,
        provider_label=PROVIDER_LABELS.get(provider or ""),
    )


@events_router.get("/{event_id}/participants/lookup", response_model=ParticipantLookupResponse)
def lookup_participant_for_pos(
    event_id: str,
    code: str = Query(min_length=1, max_length=64, description="EV-XXXXXX pass code or participant id"),
    current_user: dict[str, Any] = Depends(require_booth),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> ParticipantLookupResponse:
    """POS pass scan: resolve a Visitor Pass and, on a verified event, run a
    fresh ticket lookup so the cashier sees the holder before charging.

    Always 200 for a known pass; `ticket_verification.allowed = false` means
    the visitor must not be attached (the sale can still go ahead as Walk-Up).
    """
    from ..tenant_stats import fetch_user_booth

    clean = code.strip()
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
        event_uuid = str(event["id"])
        if not is_organizer(current_user) and not fetch_user_booth(
            cur, event_id=event_uuid, user_id=str(current_user["id"])
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only booths at this event can look up its visitors.",
            )
        participant_id: str | None
        try:
            participant_id = str(uuid.UUID(clean))
        except ValueError:
            participant_id = None
        cur.execute(
            """
            SELECT * FROM public.event_participants
            WHERE event_id = %s AND (UPPER(qr_code) = %s OR id::text = %s)
            LIMIT 1
            """,
            (event_uuid, clean.upper(), participant_id or ""),
        )
        participant = cur.fetchone()
        if not participant:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=PARTICIPANT_NOT_FOUND.format(code=clean.upper()[:20]),
            )
        cur.execute("SELECT username FROM public.users WHERE id = %s", (participant["user_id"],))
        user_row = cur.fetchone()

    verification, outcome = verify_participant_pass(
        participant, event_id=event_uuid, trigger_source="pos_pass_scan", conn=conn
    )
    if outcome is not None and outcome.result.status == "VALID":
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM public.event_participants WHERE id = %s", (participant["id"],))
            participant = cur.fetchone() or participant

    return ParticipantLookupResponse(
        participant=EventParticipantOut.model_validate(participant),
        username=str(user_row["username"]) if user_row else "Visitor",
        ticket_verification=verification,
    )


# ----------------------------------------------------------------------------
# Organizer endpoints
# ----------------------------------------------------------------------------
def _load_row(conn: Connection[dict[str, Any]], event_id: str) -> dict[str, Any]:
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                row = fetch_config_row(cur, event_id)
    except TicketingMigrationMissing as exc:
        raise _migration_missing() from exc
    return row or default_config_row(event_id)


def _config_out(row: dict[str, Any]) -> TicketingConfigOut:
    env_key = row.get("secret_env_key")
    if row.get("api_key_encrypted"):
        source = "stored"
    elif env_key and read_env_secret(env_key):
        source = "env"
    else:
        source = "none"
    hint = row.get("api_key_hint")
    return TicketingConfigOut(
        event_id=str(row["event_id"]),
        enabled=bool(row["enabled"]),
        provider_type=row["provider_type"],
        endpoint_url=row["endpoint_url"],
        has_api_key=source != "none",
        api_key_hint=f"••••{hint}" if hint and source == "stored" else None,
        api_key_source=source,
        secret_env_key=env_key,
        has_signing_secret=bool(row.get("signing_secret_encrypted")),
        hmac_enabled=bool(row["hmac_enabled"]),
        accepted_event_ids=[str(x) for x in (row.get("accepted_event_ids") or [])],
        requested_fields=[str(x) for x in row["requested_fields"]] if row.get("requested_fields") else None,
        custom_adapter_config=row.get("custom_adapter_config"),
        timeout_ms=int(row["timeout_ms"]),
        failure_policy=row["failure_policy"],
        locked_until=_iso(row.get("locked_until")),
        updated_at=_iso(row.get("updated_at")),
        secret_store_configured=is_secret_store_configured(),
    )


def _unprocessable(message: str) -> HTTPException:
    return HTTPException(status_code=422, detail=message)


def _resolve_input(
    payload: TicketingConfigIn, row: dict[str, Any], *, for_save: bool
) -> tuple[dict[str, Any], TicketingConfig]:
    """Validate a submitted config against the saved row.

    Returns (columns to store, runtime config with plaintext secrets).
    """
    provider = payload.provider_type
    endpoint = payload.endpoint_url.strip()
    if provider == "kyuucon_2026" and not endpoint:
        endpoint = KYUUCON_DEFAULT_ENDPOINT
    if provider == "mock" and not endpoint:
        endpoint = row.get("endpoint_url") or KYUUCON_DEFAULT_ENDPOINT

    try:
        env_key = validate_secret_env_key(payload.secret_env_key)
    except ValueError as exc:
        raise _unprocessable(str(exc)) from exc

    custom = payload.custom_adapter_config
    if provider == "custom_rest" or custom:
        try:
            spec = parse_custom_adapter_config(custom)
        except ValueError as exc:
            message = str(exc).splitlines()
            raise _unprocessable("Custom adapter config is invalid: " + " ".join(message[:3])[:400]) from exc
        custom = spec.model_dump(exclude_none=True)
        if provider == "custom_rest" and not endpoint:
            endpoint = (spec.url_template or "").replace("{ticket_code}", "X").replace("{event_id}", "X")
    if provider == "custom_rest" and not endpoint:
        raise _unprocessable("Custom REST needs an endpoint URL.")

    if provider != "mock":
        targets = [endpoint]
        if provider == "custom_rest" and custom and custom.get("url_template"):
            targets.append(custom["url_template"].replace("{ticket_code}", "X").replace("{event_id}", "X"))
        for target in targets:
            try:
                run_with_client(
                    lambda _client, t=target: ensure_public_url(
                        t, require_https=provider == "kyuucon_2026", resolver=verification_service.resolver
                    ),
                    timeout_s=10,
                )
            except TicketingConfigError as exc:
                raise _unprocessable(str(exc)) from exc

    # Secrets: plaintext only in memory; encrypted at rest.
    try:
        saved_api_key = decrypt_secret(row.get("api_key_encrypted"))
        saved_signing = decrypt_secret(row.get("signing_secret_encrypted"))
    except (SecretDecryptError, SecretStoreUnavailable):
        saved_api_key = saved_signing = None

    if payload.clear_api_key:
        api_key = None
    else:
        api_key = payload.api_key or saved_api_key
    if payload.clear_signing_secret:
        signing = None
    else:
        signing = payload.signing_secret or saved_signing
    runtime_api_key = api_key or read_env_secret(env_key)

    if payload.enabled and provider != "mock" and not runtime_api_key:
        raise _unprocessable("Add an API key (or a KYUUCON_* env var name) before enabling live verification.")
    if payload.hmac_enabled and not signing:
        raise _unprocessable("HMAC signing is on but no signing secret is saved.")

    columns: dict[str, Any] = {
        "enabled": payload.enabled,
        "provider_type": provider,
        "endpoint_url": endpoint,
        "secret_env_key": env_key,
        "hmac_enabled": payload.hmac_enabled,
        "accepted_event_ids": jsonb(payload.accepted_event_ids),
        "requested_fields": jsonb(payload.requested_fields),
        "custom_adapter_config": jsonb(custom),
        "timeout_ms": payload.timeout_ms,
        "failure_policy": payload.failure_policy,
    }
    if for_save:
        try:
            if payload.clear_api_key:
                columns["api_key_encrypted"] = None
                columns["api_key_hint"] = None
            elif payload.api_key:
                columns["api_key_encrypted"] = encrypt_secret(payload.api_key)
                columns["api_key_hint"] = secret_hint(payload.api_key)
            if payload.clear_signing_secret:
                columns["signing_secret_encrypted"] = None
            elif payload.signing_secret:
                columns["signing_secret_encrypted"] = encrypt_secret(payload.signing_secret)
        except SecretStoreUnavailable as exc:
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc
        credentials_changed = (
            payload.api_key is not None
            or payload.clear_api_key
            or endpoint != row.get("endpoint_url")
            or provider != row.get("provider_type")
        )
        if credentials_changed:
            columns["locked_until"] = None

    keep_lock = endpoint == row.get("endpoint_url") and payload.api_key is None
    runtime = TicketingConfig(
        event_id=str(row["event_id"]),
        enabled=payload.enabled,
        provider_type=provider,
        endpoint_url=endpoint,
        api_key=runtime_api_key,
        signing_secret=signing,
        hmac_enabled=payload.hmac_enabled,
        accepted_event_ids=tuple(payload.accepted_event_ids),
        requested_fields=tuple(payload.requested_fields or ()),
        custom_adapter_config=custom,
        timeout_ms=payload.timeout_ms,
        failure_policy=payload.failure_policy,
        locked_until=row.get("locked_until") if keep_lock else None,
    )
    return columns, runtime


def _upsert_config_row(cur: Any, event_id: str, columns: dict[str, Any]) -> dict[str, Any]:
    names = list(columns)
    insert_cols = ", ".join(["event_id", *names])
    placeholders = ", ".join(["%s"] * (len(names) + 1))
    updates = ", ".join(f"{name} = EXCLUDED.{name}" for name in names)
    cur.execute(
        f"""
        INSERT INTO public.event_ticketing_configs ({insert_cols})
        VALUES ({placeholders})
        ON CONFLICT (event_id) DO UPDATE SET {updates}, updated_at = NOW()
        RETURNING *
        """,
        (event_id, *columns.values()),
    )
    return cur.fetchone()


def prepare_new_event_config(payload: TicketingConfigIn, event_id: str) -> dict[str, Any]:
    """Phase 15 (Create New Event): validate a ticketing config for an event
    that is about to be created. Same rules as PUT .../ticketing-config (SSRF
    guards, encryption, key checks); raises 422/503 before anything is written."""
    columns, _runtime = _resolve_input(payload, default_config_row(event_id), for_save=True)
    return columns


def insert_new_event_config(cur: Any, event_id: str, columns: dict[str, Any]) -> dict[str, Any]:
    """Write the prepared config inside the caller's event-creation transaction."""
    try:
        return _upsert_config_row(cur, event_id, columns)
    except pg_errors.UndefinedTable as exc:
        raise _migration_missing() from exc
    except pg_errors.CheckViolation as exc:
        raise _unprocessable("Ticketing config has an invalid value.") from exc


def ticketing_badges(conn: Connection[dict[str, Any]]) -> dict[str, tuple[str, bool]]:
    """{event_id: (provider_type, enabled)} for every event with a saved config.
    Empty before migration 009 (no badge rather than an error)."""
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                cur.execute("SELECT event_id, provider_type, enabled FROM public.event_ticketing_configs")
                rows = cur.fetchall()
    except pg_errors.UndefinedTable:
        return {}
    return {str(r["event_id"]): (str(r["provider_type"]), bool(r["enabled"])) for r in rows}


def attach_ticketing_badge(event: dict[str, Any], badges: dict[str, tuple[str, bool]]) -> dict[str, Any]:
    badge = badges.get(str(event["id"]))
    if badge is None:
        return event
    return {**event, "ticketing_provider_type": badge[0], "ticketing_enabled": badge[1]}


def _test_response(outcome: VerificationOutcome, config: TicketingConfig, *, tested_saved: bool) -> TicketingTestResponse:
    r = outcome.result
    return TicketingTestResponse(
        valid=r.valid,
        allowed=outcome.allowed,
        status=r.status,
        ticket_status=r.ticket_status,
        holder_assigned=r.holder_assigned,
        holder_name=r.holder_name,
        holder_pairwise_id=r.holder_pairwise_id,
        ticket_tier=r.ticket_tier,
        external_event_id=r.external_event_id,
        external_event_title=r.external_event_title,
        check_in_scanned=r.check_in_scanned,
        http_status=r.http_status,
        latency_ms=r.latency_ms,
        upstream_request_id=r.upstream_request_id,
        rate_limit_remaining=r.rate_limit_remaining,
        daily_quota_remaining=r.daily_quota_remaining,
        warning_message=r.warning_message,
        ticket_code_masked=outcome.ticket_code_masked,
        locked_until=_iso(outcome.locked_until),
        provider_type=config.provider_type,
        tested_saved_config=tested_saved,
    )


@admin_router.post("/ticketing-config/test", response_model=TicketingTestResponse)
def test_presave_ticketing_config(
    payload: TicketingPresaveTestRequest,
    _: dict[str, Any] = Depends(require_organizer),
) -> TicketingTestResponse:
    """Phase 15: "Test Connection" inside Create New Event, before the event
    exists. Same validation and adapters as the per-event test; nothing is
    stored (no log row, no lock) and secrets are only used in memory."""
    draft_id = str(uuid.uuid4())
    _cols, config = _resolve_input(payload.config, default_config_row(draft_id), for_save=False)
    outcome = verification_service.verify_ticket_holder(
        event_id=draft_id,
        ticket_code=payload.ticket_code,
        trigger_source="admin_test",
        participant=None,
        config=config,
        persist_lock=False,
        record=False,
    )
    return _test_response(outcome, config, tested_saved=False)


@admin_router.get("/events/{event_id}/ticketing-config", response_model=TicketingConfigOut)
def get_ticketing_config(
    event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingConfigOut:
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
    return _config_out(_load_row(conn, str(event["id"])))


@admin_router.put("/events/{event_id}/ticketing-config", response_model=TicketingConfigOut)
def put_ticketing_config(
    event_id: str,
    payload: TicketingConfigIn,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingConfigOut:
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
    event_uuid = str(event["id"])
    row = _load_row(conn, event_uuid)
    columns, _runtime = _resolve_input(payload, row, for_save=True)

    try:
        with conn.transaction():
            with conn.cursor() as cur:
                saved = _upsert_config_row(cur, event_uuid, columns)
    except pg_errors.UndefinedTable as exc:
        raise _migration_missing() from exc
    except pg_errors.CheckViolation as exc:
        raise _unprocessable("Ticketing config has an invalid value.") from exc
    conn.commit()
    return _config_out(saved)


@admin_router.post("/events/{event_id}/ticketing-config/test", response_model=TicketingTestResponse)
def test_ticketing_config(
    event_id: str,
    payload: TicketingTestRequest,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingTestResponse:
    """Live server-side lookup through the saved (or submitted, unsaved) adapter."""
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
    event_uuid = str(event["id"])
    row = _load_row(conn, event_uuid)
    if payload.config is not None:
        _cols, config = _resolve_input(payload.config, row, for_save=False)
    else:
        try:
            config = row_to_config(row)
        except (SecretDecryptError, SecretStoreUnavailable) as exc:
            raise _unprocessable(str(exc)) from exc

    outcome = verification_service.verify_ticket_holder(
        event_id=event_uuid,
        ticket_code=payload.ticket_code,
        trigger_source="admin_test",
        participant=None,
        config=config,
        # A 429 lock belongs to the saved credentials: only record it when the
        # test used them (not an unsaved endpoint or API key).
        persist_lock=payload.config is None
        or (config.endpoint_url == row.get("endpoint_url") and payload.config.api_key is None),
    )
    return _test_response(outcome, config, tested_saved=payload.config is None)


@admin_router.get("/events/{event_id}/ticketing-config/logs", response_model=TicketingLogsResponse)
def get_ticketing_logs(
    event_id: str,
    _: dict[str, Any] = Depends(require_organizer),
    conn: Connection[dict[str, Any]] = Depends(get_db),
) -> TicketingLogsResponse:
    with conn.cursor() as cur:
        event = _event_or_404(cur, event_id)
    try:
        with conn.transaction():
            with conn.cursor() as cur:
                rows = recent_logs(cur, str(event["id"]))
    except pg_errors.UndefinedTable as exc:
        raise _migration_missing() from exc
    return TicketingLogsResponse(logs=[TicketingLogOut.model_validate(r) for r in rows])


__all__ = [
    "admin_router",
    "attach_ticketing_badge",
    "events_router",
    "insert_new_event_config",
    "prepare_new_event_config",
    "ticketing_badges",
    "verification_out",
    "verify_participant_pass",
]
