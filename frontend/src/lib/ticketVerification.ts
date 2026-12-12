// ============================================================================
// 3RD-PARTY TICKET HOLDER VERIFICATION (Phase 12)
//
// An event can verify visitor passes against an external ticketing API
// (KYUUCON 2026, a custom REST API, or the built-in mock). The backend does
// every live lookup; this module holds the shared types, the user-facing
// messages (1:1 with backend/app/services/ticketing/errors.py) and the Demo
// Mode mirror of the mock adapter (backend .../adapters/mock.py), so /admin
// Test Lookup, POS pass scans and /claim/:token all work offline.
// ============================================================================

export type TicketingProvider = 'kyuucon_2026' | 'custom_rest' | 'mock';
export type TicketingFailurePolicy = 'strict' | 'fail_open_if_checked_in';
export type TicketTriggerSource = 'pos_pass_scan' | 'claim_receipt_qr' | 'admin_test' | 'event_check_in';
export type TicketResultStatus =
  | 'VALID'
  | 'UNPAID'
  | 'INACTIVE'
  | 'NOT_FOUND'
  | 'PASS_MISMATCH'
  | 'TEMP_LOCKED'
  | 'UPSTREAM_ERROR';

export const KYUUCON_DEFAULT_ENDPOINT =
  'https://kyuucon-api.jagadsaga.group/v1/external/tickets/lookup';
export const KYUUCON_SAMPLE_PASS_IDS = [
  'kyuucon-presale-day1',
  'kyuucon-presale-day2',
  'kyuucon-presale-2day',
] as const;
export const DEFAULT_TIMEOUT_MS = 2500;
export const PASS_SCAN_WINDOW_MS = 10 * 60 * 1000;

export const PROVIDER_LABELS: Record<TicketingProvider, string> = {
  kyuucon_2026: 'KYUUCON 2026',
  custom_rest: 'Custom REST API',
  mock: 'Mock / Demo',
};

export const TICKET_PREFIX = 'Ticket not verified: ';
export const TICKET_NOT_LINKED_MESSAGE =
  'Ticket not verified: this pass has no event ticket linked yet. Check in with your ticket code to link it.';
export const TICKET_SERVICE_UNAVAILABLE_MESSAGE =
  'Ticket verification is temporarily unavailable. Nothing was charged or claimed; please retry in a moment.';
export const FAIL_OPEN_WARNING = 'Ticket service unavailable: allowed because this pass was verified before.';
export const EXTERNAL_TICKET_TAKEN_MESSAGE =
  "This ticket is already linked to another attendee's pass for this event.";
const INVALID_FORMAT_MESSAGE =
  'Ticket code format is not valid (letters, digits and dashes, 6-64 characters).';

const REJECTED: ReadonlySet<TicketResultStatus> = new Set(['UNPAID', 'INACTIVE', 'NOT_FOUND', 'PASS_MISMATCH']);
const UNAVAILABLE: ReadonlySet<TicketResultStatus> = new Set(['TEMP_LOCKED', 'UPSTREAM_ERROR']);

// ---------------------------------------------------------------------------
// API shapes (backend app/schemas.py)
// ---------------------------------------------------------------------------
export interface TicketVerification {
  enabled: boolean;
  allowed: boolean;
  valid: boolean;
  status: TicketResultStatus;
  ticket_status: 'PAID' | 'UNPAID' | 'INACTIVE' | null;
  holder_assigned: boolean;
  holder_name: string | null;
  ticket_tier: string | null;
  external_event_id: string | null;
  external_event_title: string | null;
  check_in_scanned: boolean | null;
  warning_message: string | null;
  message: string | null;
  ticket_code_masked: string | null;
  checked_at: string;
}

export interface EventTicketingStatus {
  event_id: string;
  enabled: boolean;
  provider_type: TicketingProvider | null;
  provider_label: string | null;
}

export interface CustomResponseMapping {
  valid?: string;
  ticket_status?: string;
  holder_assigned?: string;
  holder_name?: string;
  holder_pairwise_id?: string;
  event_id?: string;
  event_title?: string;
  ticket_tier?: string;
  check_in_scanned?: string;
  request_id?: string;
}

export interface CustomStatusRules {
  paid_values?: string[];
  unpaid_values?: string[];
  inactive_values?: string[];
  not_found_http_statuses?: number[];
}

export interface CustomAdapterConfig {
  method?: 'GET' | 'POST';
  url_template?: string;
  headers?: Record<string, string>;
  body_template?: Record<string, unknown>;
  response_mapping: CustomResponseMapping;
  status_rules?: CustomStatusRules;
}

export interface TicketingConfigView {
  event_id: string;
  enabled: boolean;
  provider_type: TicketingProvider;
  endpoint_url: string;
  has_api_key: boolean;
  api_key_hint: string | null;
  api_key_source: 'stored' | 'env' | 'none';
  secret_env_key: string | null;
  has_signing_secret: boolean;
  hmac_enabled: boolean;
  accepted_event_ids: string[];
  requested_fields: string[] | null;
  custom_adapter_config: CustomAdapterConfig | null;
  timeout_ms: number;
  failure_policy: TicketingFailurePolicy;
  locked_until: string | null;
  updated_at: string | null;
  secret_store_configured: boolean;
}

/** PUT body. Secrets are write-only: null keeps the saved value. */
export interface TicketingConfigInput {
  enabled: boolean;
  provider_type: TicketingProvider;
  endpoint_url: string;
  api_key?: string | null;
  clear_api_key?: boolean;
  secret_env_key?: string | null;
  signing_secret?: string | null;
  clear_signing_secret?: boolean;
  hmac_enabled: boolean;
  accepted_event_ids: string[];
  requested_fields: string[] | null;
  custom_adapter_config: CustomAdapterConfig | null;
  timeout_ms: number;
  failure_policy: TicketingFailurePolicy;
}

export interface TicketingTestResult {
  valid: boolean;
  allowed: boolean;
  status: TicketResultStatus;
  ticket_status: string | null;
  holder_assigned: boolean;
  holder_name: string | null;
  holder_pairwise_id: string | null;
  ticket_tier: string | null;
  external_event_id: string | null;
  external_event_title: string | null;
  check_in_scanned: boolean | null;
  http_status: number | null;
  latency_ms: number;
  upstream_request_id: string | null;
  rate_limit_remaining: number | null;
  daily_quota_remaining: number | null;
  warning_message: string | null;
  ticket_code_masked: string;
  locked_until: string | null;
  provider_type: TicketingProvider;
  tested_saved_config: boolean;
}

export interface TicketingLogEntry {
  id: string;
  event_id: string;
  participant_id: string | null;
  trigger_source: TicketTriggerSource;
  ticket_code_masked: string;
  result_status: TicketResultStatus;
  allowed: boolean;
  http_status: number | null;
  upstream_request_id: string | null;
  rate_limit_remaining: number | null;
  daily_quota_remaining: number | null;
  latency_ms: number;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------
export function normalizeTicketCode(raw: string | null | undefined): string {
  return (raw ?? '').trim().toUpperCase();
}

/** `KYC26-VALID-0001` -> `***-0001` (same rule as backend mask_ticket_code). */
export function maskTicketCode(raw: string | null | undefined): string {
  const alnum = normalizeTicketCode(raw).replace(/[^A-Z0-9]/g, '');
  const tail = alnum.length >= 8 ? alnum.slice(-4) : alnum.length >= 4 ? alnum.slice(-2) : '';
  return tail ? `***-${tail}` : '***';
}

/** Normalized code, or null when it is obviously not a ticket code. */
export function preflightTicketCode(raw: string | null | undefined): string | null {
  const code = normalizeTicketCode(raw);
  if (code.length < 6 || code.length > 64) return null;
  return /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code) ? code : null;
}

export function isRejectedStatus(status: TicketResultStatus): boolean {
  return REJECTED.has(status);
}

export function isUnavailableStatus(status: TicketResultStatus): boolean {
  return UNAVAILABLE.has(status);
}

/** User-facing reason for a blocked pass (backend errors.outcome_message). */
export function outcomeMessage(
  status: TicketResultStatus,
  passLabel?: string | null
): string {
  switch (status) {
    case 'UNPAID':
      return `${TICKET_PREFIX}this ticket has not been paid yet.`;
    case 'INACTIVE':
      return `${TICKET_PREFIX}this ticket is no longer active (cancelled or refunded).`;
    case 'NOT_FOUND':
      return `${TICKET_PREFIX}the ticketing provider does not recognize this ticket code.`;
    case 'PASS_MISMATCH':
      return `${TICKET_PREFIX}${passLabel || 'This pass'} is not valid for this event day.`;
    default:
      return TICKET_SERVICE_UNAVAILABLE_MESSAGE;
  }
}

/** HTTP status the backend answers with when a pass is not let through. */
export function httpStatusFor(status: TicketResultStatus): 403 | 503 {
  return REJECTED.has(status) ? 403 : 503;
}

/** "Ticket Verified · Akira Kazama · PRE SALE Day 1 Pass" */
export function holderPillLabel(v: Pick<TicketVerification, 'holder_name' | 'ticket_tier' | 'external_event_title'>): string {
  return ['Ticket Verified', v.holder_name, v.ticket_tier || v.external_event_title]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(' · ');
}

export function isTicketVerificationMessage(message: string): boolean {
  return message.startsWith(TICKET_PREFIX) || message === TICKET_SERVICE_UNAVAILABLE_MESSAGE;
}

/** Comma / whitespace separated chip input -> unique ids. */
export function parsePassIds(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const clean = part.trim();
    if (clean && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(clean) && !out.includes(clean)) out.push(clean);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mock KYUUCON (mirror of backend adapters/mock.py)
// ---------------------------------------------------------------------------
interface MockPass {
  id: string;
  title: string;
}
const DAY1: MockPass = { id: 'kyuucon-presale-day1', title: 'PRE SALE Day 1 Pass' };
const DAY2: MockPass = { id: 'kyuucon-presale-day2', title: 'PRE SALE Day 2 Pass' };
const DAY3: MockPass = { id: 'kyuucon-onsite-day3', title: 'ON SITE Day 3 Pass' };

interface MockTicket {
  ticketStatus: 'PAID' | 'UNPAID' | 'INACTIVE';
  holder?: { name: string; pairwiseId: string };
  event: MockPass;
}

export const MOCK_TICKETS: Readonly<Record<string, MockTicket>> = {
  'KYC26-VALID-0001': { ticketStatus: 'PAID', holder: { name: 'Akira Kazama', pairwiseId: 'kh_mock_akira0001' }, event: DAY1 },
  'KYC26-UNASSIGNED-0002': { ticketStatus: 'PAID', event: DAY2 },
  'KYC26-UNPAID-0003': { ticketStatus: 'UNPAID', event: DAY1 },
  'KYC26-WRONGDAY-0004': { ticketStatus: 'PAID', holder: { name: 'Rin Tohsaka', pairwiseId: 'kh_mock_rin0004' }, event: DAY3 },
  'KYC26-INACTIVE-0005': { ticketStatus: 'INACTIVE', event: DAY2 },
};
export const MOCK_OUTAGE_CODE = 'KYC26-OUTAGE-0503';
export const MOCK_SAMPLE_CODES = [
  'KYC26-VALID-0001',
  'KYC26-UNASSIGNED-0002',
  'KYC26-UNPAID-0003',
  'KYC26-NOTFOUND-404',
  'KYC26-WRONGDAY-0004',
] as const;

export interface LookupResult {
  valid: boolean;
  status: TicketResultStatus;
  ticket_status: 'PAID' | 'UNPAID' | 'INACTIVE' | null;
  holder_assigned: boolean;
  holder_name: string | null;
  holder_pairwise_id: string | null;
  ticket_tier: string | null;
  external_event_id: string | null;
  external_event_title: string | null;
  check_in_scanned: boolean | null;
  http_status: number | null;
  upstream_request_id: string | null;
  rate_limit_remaining: number | null;
  daily_quota_remaining: number | null;
  warning_message: string | null;
  latency_ms: number;
}

function emptyResult(status: TicketResultStatus, extra: Partial<LookupResult> = {}): LookupResult {
  return {
    valid: false,
    status,
    ticket_status: null,
    holder_assigned: false,
    holder_name: null,
    holder_pairwise_id: null,
    ticket_tier: null,
    external_event_id: null,
    external_event_title: null,
    check_in_scanned: null,
    http_status: null,
    upstream_request_id: null,
    rate_limit_remaining: null,
    daily_quota_remaining: null,
    warning_message: null,
    latency_ms: 0,
    ...extra,
  };
}

/** Offline lookup against the mock ticket table. */
export function mockLookup(
  rawCode: string,
  acceptedEventIds: readonly string[] = [],
  requestId: string = `mock-${Math.random().toString(16).slice(2, 14)}`
): LookupResult {
  const code = preflightTicketCode(rawCode);
  if (!code) return emptyResult('NOT_FOUND', { warning_message: INVALID_FORMAT_MESSAGE });
  const quota = { upstream_request_id: requestId, rate_limit_remaining: 119, daily_quota_remaining: 9876, latency_ms: 42 };
  if (code === MOCK_OUTAGE_CODE) {
    return emptyResult('UPSTREAM_ERROR', {
      ...quota,
      http_status: 503,
      warning_message: 'Mock KYUUCON is unavailable (503). Try again in a moment.',
    });
  }
  const ticket = MOCK_TICKETS[code];
  const lockedEvent = acceptedEventIds.length === 1 ? acceptedEventIds[0] : null;
  if (!ticket || (lockedEvent && ticket.event.id !== lockedEvent)) {
    return emptyResult('NOT_FOUND', { ...quota, http_status: 404, warning_message: 'Ticket code not found.' });
  }
  const pass = { external_event_id: ticket.event.id, external_event_title: ticket.event.title, ticket_tier: ticket.event.title };
  if (ticket.ticketStatus !== 'PAID') {
    return emptyResult(ticket.ticketStatus, {
      ...quota,
      ...pass,
      http_status: 200,
      ticket_status: ticket.ticketStatus,
      warning_message: ticket.ticketStatus === 'UNPAID' ? 'Ticket has not been paid yet.' : 'Ticket is no longer active.',
    });
  }
  const assigned = Boolean(ticket.holder);
  const valid: LookupResult = {
    ...emptyResult('VALID', { ...quota, ...pass, http_status: 200 }),
    valid: true,
    ticket_status: 'PAID',
    holder_assigned: assigned,
    holder_name: ticket.holder?.name ?? null,
    holder_pairwise_id: ticket.holder?.pairwiseId ?? null,
    check_in_scanned: false,
    warning_message: assigned ? null : 'Ticket is paid but no holder name is assigned yet.',
  };
  if (acceptedEventIds.length > 0 && !acceptedEventIds.includes(ticket.event.id)) {
    return { ...valid, valid: false, status: 'PASS_MISMATCH', warning_message: `${ticket.event.title} is not accepted for this event.` };
  }
  return valid;
}

/** failure_policy: fail-open only for an outage AND a pass verified before. */
export function decideAllowed(
  result: Pick<LookupResult, 'valid' | 'status'>,
  policy: TicketingFailurePolicy,
  participantLastVerifiedAt: string | null | undefined
): { allowed: boolean; warning: string | null } {
  if (result.valid) return { allowed: true, warning: null };
  if (isUnavailableStatus(result.status) && policy === 'fail_open_if_checked_in' && participantLastVerifiedAt) {
    return { allowed: true, warning: FAIL_OPEN_WARNING };
  }
  return { allowed: false, warning: null };
}

export function toVerification(
  result: LookupResult,
  allowed: boolean,
  maskedCode: string | null,
  warning: string | null = null,
  nowIso: string = new Date().toISOString()
): TicketVerification {
  return {
    enabled: true,
    allowed,
    valid: result.valid,
    status: result.status,
    ticket_status: result.ticket_status,
    holder_assigned: result.holder_assigned,
    holder_name: result.holder_name,
    ticket_tier: result.ticket_tier,
    external_event_id: result.external_event_id,
    external_event_title: result.external_event_title,
    check_in_scanned: result.check_in_scanned,
    warning_message: warning ?? result.warning_message,
    message: allowed ? null : outcomeMessage(result.status, result.external_event_title ?? result.external_event_id),
    ticket_code_masked: maskedCode,
    checked_at: nowIso,
  };
}

export function notLinkedVerification(nowIso: string = new Date().toISOString()): TicketVerification {
  return {
    ...toVerification(emptyResult('NOT_FOUND'), false, null, null, nowIso),
    message: TICKET_NOT_LINKED_MESSAGE,
  };
}

export function defaultConfigView(eventId: string): TicketingConfigView {
  return {
    event_id: eventId,
    enabled: false,
    provider_type: 'kyuucon_2026',
    endpoint_url: KYUUCON_DEFAULT_ENDPOINT,
    has_api_key: false,
    api_key_hint: null,
    api_key_source: 'none',
    secret_env_key: null,
    has_signing_secret: false,
    hmac_enabled: false,
    accepted_event_ids: [],
    requested_fields: null,
    custom_adapter_config: null,
    timeout_ms: DEFAULT_TIMEOUT_MS,
    failure_policy: 'strict',
    locked_until: null,
    updated_at: null,
    secret_store_configured: true,
  };
}

// ---------------------------------------------------------------------------
// Demo Mode store (kept apart from the main dataset: it holds raw ticket codes)
// ---------------------------------------------------------------------------
export const DEMO_TICKETING_KEY = 'rallypos_demo_ticketing_v1';
const MAX_DEMO_LOGS = 200;

export interface DemoTicketingStore {
  configs: Record<string, TicketingConfigView>;
  logs: TicketingLogEntry[];
  /** participant id -> raw external ticket code (never copied into the UI dataset). */
  external_codes: Record<string, string>;
}

let memoryStore: DemoTicketingStore | null = null;

function emptyStore(): DemoTicketingStore {
  return { configs: {}, logs: [], external_codes: {} };
}

export function loadDemoTicketingStore(): DemoTicketingStore {
  if (typeof window === 'undefined' || !window.localStorage) {
    memoryStore ??= emptyStore();
    return memoryStore;
  }
  try {
    const raw = window.localStorage.getItem(DEMO_TICKETING_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<DemoTicketingStore>) : {};
    return {
      configs: parsed.configs && typeof parsed.configs === 'object' ? parsed.configs : {},
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      external_codes: parsed.external_codes && typeof parsed.external_codes === 'object' ? parsed.external_codes : {},
    };
  } catch {
    return emptyStore();
  }
}

export function saveDemoTicketingStore(store: DemoTicketingStore): void {
  const trimmed = { ...store, logs: store.logs.slice(0, MAX_DEMO_LOGS) };
  if (typeof window === 'undefined' || !window.localStorage) {
    memoryStore = trimmed;
    return;
  }
  try {
    window.localStorage.setItem(DEMO_TICKETING_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota exceptions
  }
}

export function resetDemoTicketingStore(): void {
  memoryStore = emptyStore();
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(DEMO_TICKETING_KEY);
    } catch {
      // ignore
    }
  }
}

/** Was this pass let through by a POS scan in the last 10 minutes? */
export function hasRecentAllowedScan(
  logs: readonly TicketingLogEntry[],
  participantId: string,
  nowMs: number = Date.now()
): boolean {
  return logs.some(
    (log) =>
      log.participant_id === participantId &&
      log.trigger_source === 'pos_pass_scan' &&
      log.allowed &&
      nowMs - Date.parse(log.created_at) < PASS_SCAN_WINDOW_MS
  );
}
