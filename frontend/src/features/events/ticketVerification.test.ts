import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideAllowed,
  EXTERNAL_TICKET_TAKEN_MESSAGE,
  FAIL_OPEN_WARNING,
  hasRecentAllowedScan,
  holderPillLabel,
  httpStatusFor,
  isTicketVerificationMessage,
  KYUUCON_DEFAULT_ENDPOINT,
  maskTicketCode,
  MOCK_OUTAGE_CODE,
  mockLookup,
  outcomeMessage,
  parsePassIds,
  PASS_SCAN_WINDOW_MS,
  preflightTicketCode,
  TICKET_PREFIX,
  TICKET_SERVICE_UNAVAILABLE_MESSAGE,
  type TicketingConfigInput,
  type TicketingLogEntry,
} from './ticketVerification';
import { EVENT_IDS } from '../../db/seed';
import { ApiHttpError, apiClient, loadClientDataset } from '../../services/apiClient';

const PASSES = ['kyuucon-presale-day1', 'kyuucon-presale-day2', 'kyuucon-presale-2day'];

test('mask keeps only the tail (same rule as the backend)', () => {
  assert.equal(maskTicketCode(' kyc26-valid-0001 '), '***-0001');
  assert.equal(maskTicketCode('AB-12'), '***-12');
  assert.equal(maskTicketCode('XYZ'), '***');
  assert.equal(maskTicketCode(null), '***');
  assert.ok(!maskTicketCode('KYC26-VALID-0001').includes('VALID'));
});

test('preflight trims, uppercases and rejects garbage before any upstream call', () => {
  assert.equal(preflightTicketCode('  kyc26-valid-0001 '), 'KYC26-VALID-0001');
  assert.equal(preflightTicketCode('abc'), null);
  assert.equal(preflightTicketCode('KYC26 VALID 0001'), null);
  assert.equal(preflightTicketCode('KYC26--0001'), null);
  assert.equal(preflightTicketCode("'; DROP TABLE x;--"), null);
  assert.equal(preflightTicketCode('A'.repeat(65)), null);
});

test('mock KYUUCON codes map to the documented results', () => {
  const ok = mockLookup('KYC26-VALID-0001', PASSES, 'req-1');
  assert.equal(ok.valid, true);
  assert.equal(ok.status, 'VALID');
  assert.equal(ok.holder_name, 'Akira Kazama');
  assert.equal(ok.external_event_id, 'kyuucon-presale-day1');
  assert.equal(ok.upstream_request_id, 'req-1');

  const unassigned = mockLookup('KYC26-UNASSIGNED-0002', PASSES);
  assert.equal(unassigned.valid, true);
  assert.equal(unassigned.holder_assigned, false);
  assert.equal(unassigned.holder_name, null);

  const unpaid = mockLookup('KYC26-UNPAID-0003', PASSES);
  assert.equal(unpaid.valid, false);
  assert.equal(unpaid.status, 'UNPAID');
  assert.equal(unpaid.holder_name, null, 'UNPAID never exposes a holder');

  assert.equal(mockLookup('KYC26-NOTFOUND-404', PASSES).status, 'NOT_FOUND');
  assert.equal(mockLookup('KYC26-WRONGDAY-0004', PASSES).status, 'PASS_MISMATCH');
  assert.equal(mockLookup('KYC26-WRONGDAY-0004', []).status, 'VALID', 'no pass filter = any pass');
  assert.equal(mockLookup('KYC26-INACTIVE-0005', PASSES).status, 'INACTIVE');
  assert.equal(mockLookup(MOCK_OUTAGE_CODE, PASSES).status, 'UPSTREAM_ERROR');
  assert.equal(mockLookup('!!', PASSES).status, 'NOT_FOUND');
});

test('single accepted pass id acts as an eventId lock', () => {
  assert.equal(mockLookup('KYC26-VALID-0001', ['kyuucon-presale-day1']).status, 'VALID');
  assert.equal(mockLookup('KYC26-VALID-0001', ['kyuucon-presale-day2']).status, 'NOT_FOUND');
});

test('failure policy: fail-open only for an outage on a pass verified before', () => {
  const outage = { valid: false, status: 'UPSTREAM_ERROR' as const };
  assert.deepEqual(decideAllowed(outage, 'strict', '2026-12-01T00:00:00Z'), { allowed: false, warning: null });
  assert.deepEqual(decideAllowed(outage, 'fail_open_if_checked_in', null), { allowed: false, warning: null });
  assert.deepEqual(decideAllowed(outage, 'fail_open_if_checked_in', '2026-12-01T00:00:00Z'), {
    allowed: true,
    warning: FAIL_OPEN_WARNING,
  });
  const unpaid = { valid: false, status: 'UNPAID' as const };
  assert.equal(decideAllowed(unpaid, 'fail_open_if_checked_in', '2026-12-01T00:00:00Z').allowed, false);
  assert.equal(decideAllowed({ valid: true, status: 'VALID' }, 'strict', null).allowed, true);
});

test('messages and HTTP statuses match the backend contract', () => {
  for (const status of ['UNPAID', 'INACTIVE', 'NOT_FOUND', 'PASS_MISMATCH'] as const) {
    assert.ok(outcomeMessage(status).startsWith(TICKET_PREFIX));
    assert.equal(httpStatusFor(status), 403);
    assert.ok(isTicketVerificationMessage(outcomeMessage(status)));
  }
  assert.equal(outcomeMessage('TEMP_LOCKED'), TICKET_SERVICE_UNAVAILABLE_MESSAGE);
  assert.equal(httpStatusFor('UPSTREAM_ERROR'), 503);
  assert.ok(isTicketVerificationMessage(TICKET_SERVICE_UNAVAILABLE_MESSAGE));
  assert.ok(outcomeMessage('PASS_MISMATCH', 'ON SITE Day 3 Pass').includes('ON SITE Day 3 Pass'));
});

test('holder pill label skips missing parts', () => {
  assert.equal(
    holderPillLabel({ holder_name: 'Akira Kazama', ticket_tier: 'PRE SALE Day 1 Pass', external_event_title: null }),
    'Ticket Verified · Akira Kazama · PRE SALE Day 1 Pass'
  );
  assert.equal(
    holderPillLabel({ holder_name: null, ticket_tier: null, external_event_title: 'PRE SALE Day 2 Pass' }),
    'Ticket Verified · PRE SALE Day 2 Pass'
  );
});

test('pass id chips: split, dedupe, drop junk', () => {
  assert.deepEqual(parsePassIds(' kyuucon-presale-day1, kyuucon-presale-day2\nkyuucon-presale-day1 '), [
    'kyuucon-presale-day1',
    'kyuucon-presale-day2',
  ]);
  assert.deepEqual(parsePassIds('<script>, ,ok.id:1'), ['ok.id:1']);
});

test('checkout trusts only an allowed POS scan of the same pass within the window', () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  const log = (over: Partial<TicketingLogEntry>): TicketingLogEntry => ({
    id: 'l',
    event_id: 'e',
    participant_id: 'p1',
    trigger_source: 'pos_pass_scan',
    ticket_code_masked: '***-0001',
    result_status: 'VALID',
    allowed: true,
    http_status: 200,
    upstream_request_id: null,
    rate_limit_remaining: null,
    daily_quota_remaining: null,
    latency_ms: 10,
    created_at: new Date(now - 60_000).toISOString(),
    ...over,
  });
  assert.equal(hasRecentAllowedScan([log({})], 'p1', now), true);
  assert.equal(hasRecentAllowedScan([log({ allowed: false })], 'p1', now), false);
  assert.equal(hasRecentAllowedScan([log({ participant_id: 'p2' })], 'p1', now), false);
  assert.equal(hasRecentAllowedScan([log({ trigger_source: 'admin_test' })], 'p1', now), false);
  assert.equal(
    hasRecentAllowedScan([log({ created_at: new Date(now - PASS_SCAN_WINDOW_MS - 1).toISOString() })], 'p1', now),
    false
  );
});

// ---------------------------------------------------------------------------
// Demo Mode parity (apiClient offline fallbacks)
// ---------------------------------------------------------------------------
const MOCK_INPUT: TicketingConfigInput = {
  enabled: true,
  provider_type: 'mock',
  endpoint_url: KYUUCON_DEFAULT_ENDPOINT,
  hmac_enabled: false,
  accepted_event_ids: PASSES,
  requested_fields: null,
  custom_adapter_config: null,
  timeout_ms: 2500,
  failure_policy: 'strict',
};

test('demo: admin config never echoes secrets and Test Lookup works offline', async () => {
  apiClient.resetLocalState();
  await apiClient.loginDemo('admin');
  const eventId = EVENT_IDS.ACTIVE_COMIFURO;

  const initial = await apiClient.getTicketingConfig(eventId);
  assert.equal(initial.enabled, false);
  assert.equal(initial.provider_type, 'kyuucon_2026');
  assert.equal(initial.endpoint_url, KYUUCON_DEFAULT_ENDPOINT);

  const saved = await apiClient.saveTicketingConfig(eventId, {
    ...MOCK_INPUT,
    provider_type: 'kyuucon_2026',
    api_key: 'kyuu_demo_test_key_ABCD1234',
  });
  assert.equal(saved.has_api_key, true);
  assert.ok(saved.api_key_hint?.endsWith('1234'));
  assert.ok(!JSON.stringify(saved).includes('kyuu_demo_test_key'), 'plaintext key never returned');

  const tested = await apiClient.testTicketingConfig(eventId, 'kyc26-valid-0001', MOCK_INPUT);
  assert.equal(tested.valid, true);
  assert.equal(tested.holder_name, 'Akira Kazama');
  assert.equal(tested.ticket_code_masked, '***-0001');

  const { logs } = await apiClient.getTicketingLogs(eventId);
  assert.ok(logs.length >= 1);
  assert.ok(!JSON.stringify(logs).includes('KYC26-VALID-0001'), 'logs hold masked codes only');
  apiClient.resetLocalState();
});

test('demo: external ticket check-in, POS scan badge, and rejected codes', async () => {
  apiClient.resetLocalState();
  const eventId = EVENT_IDS.ACTIVE_COMIFURO;
  await apiClient.loginDemo('admin');
  await apiClient.saveTicketingConfig(eventId, MOCK_INPUT);
  assert.equal((await apiClient.getEventTicketing(eventId)).enabled, true);
  // Verification alone leaves an open event open.
  assert.equal(loadClientDataset().events.find((e) => e.id === eventId)?.check_in_mode, 'open');
  await apiClient.updateEventCheckInMode(eventId, 'ticket_required');

  const { user } = await apiClient.loginDemo('fresh_buyer');
  await assert.rejects(
    apiClient.checkInEvent(eventId, { uid_code: 'KYC26-UNPAID-0003' }, user.id),
    (err: unknown) => err instanceof ApiHttpError && err.status === 403 && err.message.startsWith(TICKET_PREFIX)
  );
  await assert.rejects(
    apiClient.checkInEvent(eventId, { uid_code: 'KYC26-WRONGDAY-0004' }, user.id),
    (err: unknown) => err instanceof ApiHttpError && err.status === 403
  );

  const res = await apiClient.checkInEvent(eventId, { uid_code: 'KYC26-VALID-0001' }, user.id);
  assert.equal(res.participant.holder_name, 'Akira Kazama');
  assert.equal(res.participant.external_ticket_masked, '***-0001');
  assert.ok(
    !JSON.stringify(loadClientDataset()).includes('KYC26-VALID-0001'),
    'the main dataset never stores the raw external code'
  );

  const scan = await apiClient.lookupParticipantForPos(eventId, res.participant.qr_code);
  assert.equal(scan.participant.id, res.participant.id);
  assert.equal(scan.ticket_verification?.allowed, true);
  assert.equal(
    holderPillLabel(scan.ticket_verification!),
    'Ticket Verified · Akira Kazama · PRE SALE Day 1 Pass'
  );

  const other = await apiClient.loginDemo('active_buyer');
  await assert.rejects(
    apiClient.checkInEvent(eventId, { uid_code: 'KYC26-VALID-0001' }, other.user.id),
    (err: unknown) => err instanceof ApiHttpError && err.status === 409 && err.message === EXTERNAL_TICKET_TAKEN_MESSAGE
  );
  apiClient.resetLocalState();
});
