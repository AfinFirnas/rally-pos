/**
 * Phase 12 Demo Mode ticket verification: a mirror of the backend service.
 *
 * Demo Mode always answers from the built-in mock KYUUCON table, whatever
 * provider is configured: a browser must never hold or send live API keys.
 */
import { ApiHttpError } from '../../services/api/http';
import { createUuid } from '../../services/api/localStore';
import {
  decideAllowed,
  httpStatusFor,
  KYUUCON_DEFAULT_ENDPOINT,
  loadDemoTicketingStore,
  maskTicketCode,
  mockLookup,
  normalizeTicketCode,
  notLinkedVerification,
  PROVIDER_LABELS,
  saveDemoTicketingStore,
  TICKET_NOT_LINKED_MESSAGE,
  toVerification,
  type LookupResult,
  type TicketingConfigInput,
  type TicketingConfigView,
  type TicketingLogEntry,
  type TicketingTestResult,
  type TicketTriggerSource,
  type TicketVerification,
} from './ticketVerification';
import type { DemoSeedDataset, EventParticipant } from '../../types/types';

/** The event's saved config, only when verification is switched on. */
export function demoEnabledTicketingConfig(eventId: string): TicketingConfigView | null {
  const config = loadDemoTicketingStore().configs[eventId];
  return config && config.enabled ? config : null;
}

/** One mock lookup, recorded in the masked log like the backend does. */
export function demoTicketLookup(args: {
  eventId: string;
  code: string;
  source: TicketTriggerSource;
  participant: EventParticipant | null;
  config: TicketingConfigView;
}): { result: LookupResult; verification: TicketVerification } {
  const code = normalizeTicketCode(args.code);
  const masked = maskTicketCode(code);
  const result = mockLookup(code, args.config.accepted_event_ids);
  const { allowed, warning } = decideAllowed(
    result,
    args.config.failure_policy,
    args.participant?.last_verified_at ?? null
  );
  const nowIso = new Date().toISOString();
  const store = loadDemoTicketingStore();
  const log: TicketingLogEntry = {
    id: createUuid(),
    event_id: args.eventId,
    participant_id: args.participant?.id ?? null,
    trigger_source: args.source,
    ticket_code_masked: masked,
    result_status: result.status,
    allowed,
    http_status: result.http_status,
    upstream_request_id: result.upstream_request_id,
    rate_limit_remaining: result.rate_limit_remaining,
    daily_quota_remaining: result.daily_quota_remaining,
    latency_ms: result.latency_ms,
    created_at: nowIso,
  };
  saveDemoTicketingStore({ ...store, logs: [log, ...store.logs] });
  return { result, verification: toVerification(result, allowed, masked, warning, nowIso) };
}

/** A VALID lookup refreshes the pass's holder snapshot (never a validity cache). */
export function withHolderSnapshot(
  participant: EventParticipant,
  result: LookupResult,
  nowIso: string
): EventParticipant {
  if (result.status !== 'VALID') return participant;
  return {
    ...participant,
    holder_name: result.holder_name,
    ticket_tier: result.ticket_tier,
    last_verified_at: nowIso,
  };
}

/** Throw the backend's 403 / 503 when a lookup does not allow the pass. */
export function assertTicketAllowed(result: LookupResult, verification: TicketVerification): void {
  if (!verification.allowed) {
    throw new ApiHttpError(verification.message ?? TICKET_NOT_LINKED_MESSAGE, httpStatusFor(result.status));
  }
}

/**
 * Fresh lookup of the ticket a pass checked in with. null when the event
 * does not verify tickets. Throws 403 / 503 (like the backend) when
 * `enforce` is set and the pass may not be used.
 */
export function demoVerifyPass(
  participant: EventParticipant,
  source: TicketTriggerSource,
  enforce: boolean
): { verification: TicketVerification; participant: EventParticipant } | null {
  const config = demoEnabledTicketingConfig(participant.event_id);
  if (!config) return null;
  const code = loadDemoTicketingStore().external_codes[participant.id];
  if (!code) {
    if (enforce) throw new ApiHttpError(TICKET_NOT_LINKED_MESSAGE, 403);
    return { verification: notLinkedVerification(), participant };
  }
  const { result, verification } = demoTicketLookup({
    eventId: participant.event_id,
    code,
    source,
    participant,
    config,
  });
  if (enforce) assertTicketAllowed(result, verification);
  return { verification, participant: withHolderSnapshot(participant, result, verification.checked_at) };
}

export function replaceParticipant(ds: DemoSeedDataset, participant: EventParticipant): DemoSeedDataset {
  return {
    ...ds,
    event_participants: ds.event_participants.map((p) => (p.id === participant.id ? participant : p)),
  };
}

/** Same validation as the backend's resolve_input; keeps only a masked key hint. */
export function demoConfigFromInput(
  eventId: string,
  input: TicketingConfigInput,
  saved: TicketingConfigView
): TicketingConfigView {
  const endpoint =
    input.endpoint_url.trim() || (input.provider_type === 'kyuucon_2026' ? KYUUCON_DEFAULT_ENDPOINT : saved.endpoint_url);
  if (input.provider_type !== 'mock' && !/^https:\/\//i.test(endpoint)) {
    throw new ApiHttpError('Endpoint URL must use https://.', 422);
  }
  if (input.provider_type === 'custom_rest' && !input.custom_adapter_config?.response_mapping) {
    throw new ApiHttpError("Custom adapter config is invalid: map at least 'valid' or 'ticket_status'.", 422);
  }
  const apiKey = input.clear_api_key ? null : input.api_key?.trim() || null;
  const hasApiKey = input.clear_api_key ? false : Boolean(apiKey) || saved.has_api_key;
  const hasSigning = input.clear_signing_secret ? false : Boolean(input.signing_secret?.trim()) || saved.has_signing_secret;
  if (input.enabled && input.provider_type !== 'mock' && !hasApiKey && !input.secret_env_key) {
    throw new ApiHttpError('Add an API key (or a KYUUCON_* env var name) before enabling live verification.', 422);
  }
  if (input.hmac_enabled && !hasSigning) {
    throw new ApiHttpError('HMAC signing is on but no signing secret is saved.', 422);
  }
  return {
    ...saved,
    event_id: eventId,
    enabled: input.enabled,
    provider_type: input.provider_type,
    endpoint_url: endpoint,
    has_api_key: hasApiKey,
    // Demo Mode keeps only the masked hint, never the key itself.
    api_key_hint: apiKey ? (apiKey.length >= 12 ? `••••${apiKey.slice(-4)}` : null) : input.clear_api_key ? null : saved.api_key_hint,
    api_key_source: hasApiKey ? 'stored' : 'none',
    secret_env_key: input.secret_env_key?.trim() || null,
    has_signing_secret: hasSigning,
    hmac_enabled: input.hmac_enabled,
    accepted_event_ids: [...input.accepted_event_ids],
    requested_fields: input.requested_fields && input.requested_fields.length > 0 ? [...input.requested_fields] : null,
    custom_adapter_config: input.custom_adapter_config,
    timeout_ms: input.timeout_ms,
    failure_policy: input.failure_policy,
    updated_at: new Date().toISOString(),
  };
}

export function saveDemoTicketingConfig(eventId: string, config: TicketingConfigView): void {
  const store = loadDemoTicketingStore();
  saveDemoTicketingStore({ ...store, configs: { ...store.configs, [eventId]: config } });
}

/** "Test Connection" result shape; non-mock providers are only simulated. */
export function demoTestResult(
  result: LookupResult,
  config: TicketingConfigView,
  ticketCode: string,
  testedSaved: boolean
): TicketingTestResult {
  const simulated =
    config.provider_type === 'mock'
      ? null
      : `Demo Mode: simulated with the built-in mock (no request was sent to ${PROVIDER_LABELS[config.provider_type]}).`;
  return {
    ...result,
    allowed: result.valid,
    warning_message: [result.warning_message, simulated].filter(Boolean).join(' ') || null,
    ticket_code_masked: maskTicketCode(ticketCode),
    locked_until: null,
    provider_type: config.provider_type,
    tested_saved_config: testedSaved,
  };
}
