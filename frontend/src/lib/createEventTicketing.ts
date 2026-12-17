// Phase 15: the optional "Third-Party Ticketing API Integration" section of
// the organizer's Create New Event form. Pure helpers (unit tested).
import { customToConfig, DEFAULT_CUSTOM, listOf, type CustomDraft } from './customAdapterDraft';
import {
  DEFAULT_TIMEOUT_MS,
  KYUUCON_DEFAULT_ENDPOINT,
  parsePassIds,
  type TicketingConfigInput,
  type TicketingProvider,
} from '../features/events/ticketVerification';

export type CreateEventTicketingChoice = 'none' | TicketingProvider;

export interface CreateEventTicketingDraft {
  provider: CreateEventTicketingChoice;
  endpoint: string;
  keySource: 'key' | 'env';
  apiKey: string;
  envKey: string;
  hmacEnabled: boolean;
  signingSecret: string;
  /** Comma / space separated, e.g. "kyuucon-presale-day1, kyuucon-presale-day2". */
  passIds: string;
  scopes: string;
  custom: CustomDraft;
}

export const KYUUCON_DEFAULT_ENV_KEY = 'KYUUCON_API_KEY';
export const KYUUCON_EXAMPLE_PASS_IDS = 'kyuucon-presale-day1, kyuucon-presale-day2, kyuucon-presale-2day';

export const EMPTY_CREATE_EVENT_TICKETING: CreateEventTicketingDraft = {
  provider: 'none',
  endpoint: '',
  keySource: 'key',
  apiKey: '',
  envKey: KYUUCON_DEFAULT_ENV_KEY,
  hmacEnabled: false,
  signingSecret: '',
  passIds: '',
  scopes: '',
  custom: DEFAULT_CUSTOM,
};

export const CREATE_EVENT_PROVIDER_OPTIONS: ReadonlyArray<{
  id: CreateEventTicketingChoice;
  title: string;
  detail: string;
}> = [
  { id: 'none', title: 'None (RallyPOS Codes Only)', detail: 'Visitors check in with RallyPOS ticket codes.' },
  { id: 'kyuucon_2026', title: 'KYUUCON 2026', detail: 'Built-in External Ticket Lookup API.' },
  { id: 'custom_rest', title: 'Custom REST API', detail: 'Any HTTPS ticketing API, dot-path mapping.' },
  { id: 'mock', title: 'Mock / Demo (Built-in)', detail: 'KYUUCON look-alike. No network, no key.' },
];

/** Short badge on the organizer's event cards ("All Events"). */
export const TICKETING_BADGE_LABELS: Record<TicketingProvider, string> = {
  kyuucon_2026: 'KYUUCON 2026 API',
  custom_rest: 'Custom API',
  mock: 'Mock Ticketing',
};

/** Switch provider: KYUUCON pre-fills its lookup endpoint; others clear it. */
export function chooseCreateEventProvider(
  draft: CreateEventTicketingDraft,
  provider: CreateEventTicketingChoice
): CreateEventTicketingDraft {
  if (provider === draft.provider) return draft;
  let endpoint = draft.endpoint;
  if (provider === 'kyuucon_2026') endpoint = KYUUCON_DEFAULT_ENDPOINT;
  else if (provider === 'custom_rest' && endpoint === KYUUCON_DEFAULT_ENDPOINT) endpoint = '';
  return { ...draft, provider, endpoint };
}

/**
 * The `ticketing_verification` body for POST /api/organizer/events (null =
 * None). Throws an Error with a user-facing message for an incomplete form;
 * the server re-validates everything (SSRF guards, key checks).
 */
export function buildCreateEventTicketingInput(draft: CreateEventTicketingDraft): TicketingConfigInput | null {
  if (draft.provider === 'none') return null;
  const provider = draft.provider;
  const endpoint = draft.endpoint.trim();
  if (provider === 'custom_rest') {
    if (!endpoint) throw new Error('Custom REST API needs an endpoint URL.');
    if (!/^https:\/\//i.test(endpoint)) throw new Error('Ticketing endpoint URL must use https://.');
  }
  if (provider === 'kyuucon_2026' && endpoint && !/^https:\/\//i.test(endpoint)) {
    throw new Error('KYUUCON endpoint URL must use https://.');
  }

  const needsKey = provider !== 'mock';
  const apiKey = needsKey && draft.keySource === 'key' ? draft.apiKey.trim() : '';
  const envKey = needsKey && draft.keySource === 'env' ? draft.envKey.trim().toUpperCase() : '';
  if (needsKey && !apiKey && !envKey) {
    throw new Error(
      draft.keySource === 'env'
        ? 'Enter the server env var that holds the API key (e.g. KYUUCON_API_KEY).'
        : 'Paste the API key (or switch to a server env var).'
    );
  }
  const hmac = provider !== 'custom_rest' && draft.hmacEnabled;
  const signing = hmac ? draft.signingSecret.trim() : '';
  if (hmac && !signing) throw new Error('HMAC signing is on: add the signing secret.');

  const passIds = parsePassIds(draft.passIds);
  if (passIds.length > 20) throw new Error('Accept at most 20 pass event IDs.');
  const scopes = listOf(draft.scopes);
  if (scopes.length > 12) throw new Error('Request at most 12 scopes.');

  return {
    enabled: true,
    provider_type: provider,
    endpoint_url: provider === 'mock' ? '' : endpoint,
    api_key: apiKey || null,
    clear_api_key: false,
    secret_env_key: envKey || null,
    signing_secret: signing || null,
    clear_signing_secret: false,
    hmac_enabled: hmac,
    accepted_event_ids: passIds,
    requested_fields: scopes.length ? scopes : null,
    custom_adapter_config: provider === 'custom_rest' ? customToConfig(draft.custom) : null,
    timeout_ms: DEFAULT_TIMEOUT_MS,
    failure_policy: 'strict',
  };
}
