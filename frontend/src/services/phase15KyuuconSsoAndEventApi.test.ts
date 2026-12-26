// Phase 15: "Continue with KYUUCON" (SSO + 1-step username onboarding, incl.
// Demo Mode) and the 3rd-party ticketing API inside "Create New Event".
import test from 'node:test';
import assert from 'node:assert/strict';
import { USER_IDS } from '../db/seed';
import {
  DEMO_KYUUCON_ACCOUNTS,
  emailForNewKyuuconAccount,
  encodeDemoOnboardingToken,
  KYUUCON_BRAND,
  parseKyuuconFragment,
  readOnboardingClaims,
  resolveDemoKyuuconAccount,
  suggestDisplayName,
} from '../features/identity/kyuuconSso';
import {
  buildCreateEventTicketingInput,
  chooseCreateEventProvider,
  CREATE_EVENT_PROVIDER_OPTIONS,
  EMPTY_CREATE_EVENT_TICKETING,
  TICKETING_BADGE_LABELS,
  type CreateEventTicketingDraft,
} from '../lib/createEventTicketing';
import { KYUUCON_DEFAULT_ENDPOINT, loadDemoTicketingStore } from '../features/events/ticketVerification';
import type { UserRecord } from '../types/types';
import { ApiHttpError, apiClient, loadLocalDataset } from './apiClient';

async function expectHttp(status: number, fn: () => Promise<unknown>, pattern?: RegExp): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof ApiHttpError, `expected ApiHttpError, got ${String(err)}`);
    assert.equal(err.status, status, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

const account = (name: string) => {
  const found = DEMO_KYUUCON_ACCOUNTS.find((a) => a.name.startsWith(name));
  assert.ok(found, name);
  return found;
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('callback fragment parsing', () => {
  const f = parseKyuuconFragment('#login_ticket=abc.def.ghi&next=%2Fclaim%2Fx&linked=1');
  assert.deepEqual(f, { loginTicket: 'abc.def.ghi', onboardingToken: null, next: '/claim/x', error: null, linked: true });
  const e = parseKyuuconFragment('error=KYUUCON+sign-in+was+cancelled.');
  assert.equal(e.error, 'KYUUCON sign-in was cancelled.');
  assert.equal(parseKyuuconFragment('').loginTicket, null);
});

test('onboarding claims are readable from a server JWT and a Demo token (display only)', () => {
  const payload = { sub: 'ks_1', name: 'Akira Kazama', email: 'akira@kyuucon.example', email_verified: true, exp: 2e9 };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const claims = readOnboardingClaims(`eyJhbGciOiJIUzI1NiJ9.${b64}.signature`);
  assert.deepEqual(claims, { ...payload });
  const demo = readOnboardingClaims(encodeDemoOnboardingToken(account('Akira')));
  assert.equal(demo?.name, 'Akira Kazama');
  assert.equal(demo?.email_verified, true);
  assert.equal(readOnboardingClaims('garbage'), null);
  assert.equal(readOnboardingClaims('a.bm90LWpzb24.c'), null);
});

test('display name suggestion trims, collapses spaces and respects 32 chars', () => {
  assert.equal(suggestDisplayName('  Akira   Kazama '), 'Akira Kazama');
  assert.equal(suggestDisplayName(null), '');
  assert.equal(suggestDisplayName('x'.repeat(40)).length, 32);
});

test('Demo resolution: sub first, verified email links, unverified never links', () => {
  const users = [
    { id: 'u1', email: 'rizky.pratama@demo.id', kyuucon_sub: null },
    { id: 'u2', email: 'nadia.putri@demo.id' },
    { id: 'u3', email: 'other@demo.id', kyuucon_sub: 'ks_known' },
  ] as unknown as UserRecord[];
  assert.deepEqual(resolveDemoKyuuconAccount(users, { sub: 'ks_known', email: 'x@y.z', email_verified: false }), {
    kind: 'session',
    userId: 'u3',
    linkSub: false,
  });
  assert.deepEqual(
    resolveDemoKyuuconAccount(users, { sub: 'ks_new', email: 'Rizky.Pratama@demo.id', email_verified: true }),
    { kind: 'session', userId: 'u1', linkSub: true }
  );
  assert.deepEqual(
    resolveDemoKyuuconAccount(users, { sub: 'ks_new', email: 'nadia.putri@demo.id', email_verified: false }),
    { kind: 'onboarding' }
  );
  // A verified email that is already linked to another KYUUCON account is not re-linked.
  assert.deepEqual(resolveDemoKyuuconAccount(users, { sub: 'ks_x', email: 'other@demo.id', email_verified: true }), {
    kind: 'onboarding',
  });
});

test('new KYUUCON accounts only keep a verified, unused email', () => {
  const users = [{ email: 'taken@demo.id' }] as unknown as UserRecord[];
  const pick = (email: string | null, email_verified: boolean, typed?: string) =>
    emailForNewKyuuconAccount(users, { email, email_verified }, typed);
  assert.deepEqual(pick('A@K.example', true), { email: 'a@k.example', verified: true });
  assert.deepEqual(pick('A@K.example', true, 'other@k.example'), { email: 'a@k.example', verified: true });
  assert.deepEqual(pick('a@k.example', false), { email: 'a@k.example', verified: false });
  assert.deepEqual(pick('a@k.example', false, ' Mine@K.example '), { email: 'mine@k.example', verified: false });
  // Somebody else's address is never adopted as verified.
  assert.deepEqual(pick('taken@demo.id', true), { email: 'taken@demo.id', verified: false });
  assert.equal(pick(null, false), null);
});

test('KYUUCON brand colors meet WCAG AA in every theme (fixed colors)', () => {
  const lum = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  };
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  assert.ok(ratio(KYUUCON_BRAND.text, KYUUCON_BRAND.surface) >= 4.5);
  assert.ok(ratio(KYUUCON_BRAND.text, KYUUCON_BRAND.surfaceHover) >= 4.5);
  assert.ok(ratio(KYUUCON_BRAND.markText, KYUUCON_BRAND.mark) >= 4.5);
  // Non-text boundary against the button face (WCAG 1.4.11).
  assert.ok(ratio(KYUUCON_BRAND.border, KYUUCON_BRAND.surface) >= 3);
});

// ---------------------------------------------------------------------------
// Demo Mode end to end
// ---------------------------------------------------------------------------

test('Demo Mode shows the KYUUCON button with the simulated modal', async () => {
  assert.deepEqual(await apiClient.getKyuuconSsoConfig(), { enabled: true, mode: 'demo' });
});

test('Demo: existing KYUUCON account (verified email) signs straight in and links by sub', async () => {
  const first = apiClient.demoKyuuconSignIn(account('Rizky'));
  assert.equal(first.kind, 'session');
  if (first.kind !== 'session') return;
  assert.equal(first.auth.user.id, USER_IDS.BUYER_01);
  assert.equal(first.linked, true);
  assert.equal(first.auth.user.kyuucon_linked, true);
  const again = apiClient.demoKyuuconSignIn(account('Rizky'));
  assert.equal(again.kind === 'session' && again.linked, false);
});

test('Demo: new KYUUCON account -> unique display name -> returning sign-in skips the step', async () => {
  const before = loadLocalDataset().users.length;
  const start = apiClient.demoKyuuconSignIn(account('Akira'));
  assert.equal(start.kind, 'onboarding');
  if (start.kind !== 'onboarding') return;
  assert.equal(loadLocalDataset().users.length, before, 'no account before a name is chosen');

  await expectHttp(409, () => apiClient.completeKyuuconSignIn(start.onboardingToken, 'RizkyPratama'), /already taken/);
  await expectHttp(409, () => apiClient.completeKyuuconSignIn(start.onboardingToken, '  rizkypratama '));
  await assert.rejects(() => apiClient.completeKyuuconSignIn(start.onboardingToken, 'A'), /2-32/);

  const outcome = await apiClient.completeKyuuconSignIn(start.onboardingToken, '  Akira   Kazama ');
  assert.equal(outcome.kind, 'session', 'KYUUCON verified this address: no code');
  if (outcome.kind !== 'session') return;
  const done = outcome.auth;
  assert.equal(done.user.username, 'Akira Kazama');
  assert.equal(done.user.email, 'akira.kazama@kyuucon.example');
  assert.equal(done.user.has_password, false);
  assert.equal(done.user.kyuucon_linked, true);
  assert.ok(done.user.roles.includes('buyer'));
  await expectHttp(409, () => apiClient.completeKyuuconSignIn(start.onboardingToken, 'AkiraTwo'));

  const back = apiClient.demoKyuuconSignIn(account('Akira'));
  assert.equal(back.kind, 'session');
  assert.equal(back.kind === 'session' && back.auth.user.id, done.user.id);
});

test('Demo: unverified email never takes over the matching account', async () => {
  const start = apiClient.demoKyuuconSignIn(account('Nadia'));
  assert.equal(start.kind, 'onboarding');
  const nadia = loadLocalDataset().users.find((u) => u.email === 'nadia.putri@demo.id');
  assert.ok(nadia && !nadia.kyuucon_sub);
  if (start.kind !== 'onboarding') return;
  await expectHttp(409, () => apiClient.completeKyuuconSignIn(start.onboardingToken, 'NadiaKyuucon'), /already/);

  // Her own address works, once she enters the code sent to it.
  const outcome = await apiClient.completeKyuuconSignIn(start.onboardingToken, 'NadiaKyuucon', 'nadia.k@kyuucon.example');
  assert.equal(outcome.kind, 'verify');
  if (outcome.kind !== 'verify') return;
  assert.equal(apiClient.demoKyuuconSignIn(account('Nadia')).kind, 'verify', 'KYUUCON does not skip the code');
  const { user } = await apiClient.verifyEmailOtp(outcome.pending, outcome.pending.demoCode!);
  assert.deepEqual([user.email, user.kyuucon_linked], ['nadia.k@kyuucon.example', true]);
  assert.notEqual(user.id, nadia.id);
  assert.equal(apiClient.demoKyuuconSignIn(account('Nadia')).kind, 'session');
});

test('Demo: an expired onboarding token is refused', async () => {
  const old = encodeDemoOnboardingToken(
    { sub: 'ks_demo_old', name: 'Old', email: 'old@k.example', email_verified: true, hint: '' },
    Date.now() - 11 * 60 * 1000
  );
  await expectHttp(401, () => apiClient.completeKyuuconSignIn(old, 'OldTimer'));
});

// ---------------------------------------------------------------------------
// Create New Event: ticketing API section
// ---------------------------------------------------------------------------

const draft = (over: Partial<CreateEventTicketingDraft>): CreateEventTicketingDraft => ({
  ...EMPTY_CREATE_EVENT_TICKETING,
  ...over,
});

test('provider options: None is the default and first', () => {
  assert.equal(EMPTY_CREATE_EVENT_TICKETING.provider, 'none');
  assert.deepEqual(
    CREATE_EVENT_PROVIDER_OPTIONS.map((o) => o.title),
    ['None (RallyPOS Codes Only)', 'KYUUCON 2026', 'Custom REST API', 'Mock / Demo (Built-in)']
  );
  assert.equal(buildCreateEventTicketingInput(EMPTY_CREATE_EVENT_TICKETING), null);
  assert.deepEqual(TICKETING_BADGE_LABELS, {
    kyuucon_2026: 'KYUUCON 2026 API',
    custom_rest: 'Custom API',
    mock: 'Mock Ticketing',
  });
});

test('KYUUCON 2026 pre-fills its endpoint and needs a key or env var', () => {
  const k = chooseCreateEventProvider(EMPTY_CREATE_EVENT_TICKETING, 'kyuucon_2026');
  assert.equal(k.endpoint, KYUUCON_DEFAULT_ENDPOINT);
  assert.throws(() => buildCreateEventTicketingInput(k), /API key/);
  const withKey = buildCreateEventTicketingInput({
    ...k,
    apiKey: ' kyk_live_123456789 ',
    passIds: 'kyuucon-presale-day1, kyuucon-presale-day2,kyuucon-presale-2day',
    scopes: 'holder.name',
  });
  assert.equal(withKey?.provider_type, 'kyuucon_2026');
  assert.equal(withKey?.enabled, true);
  assert.equal(withKey?.api_key, 'kyk_live_123456789');
  assert.deepEqual(withKey?.accepted_event_ids, ['kyuucon-presale-day1', 'kyuucon-presale-day2', 'kyuucon-presale-2day']);
  assert.deepEqual(withKey?.requested_fields, ['holder.name']);
  const env = buildCreateEventTicketingInput({ ...k, keySource: 'env', envKey: 'kyuucon_api_key' });
  assert.equal(env?.secret_env_key, 'KYUUCON_API_KEY');
  assert.equal(env?.api_key, null);
  assert.throws(() => buildCreateEventTicketingInput({ ...k, apiKey: 'k', hmacEnabled: true }), /signing secret/);
  assert.equal(buildCreateEventTicketingInput({ ...k, apiKey: 'k', hmacEnabled: true, signingSecret: 's' })?.hmac_enabled, true);
});

test('Custom REST is HTTPS only and carries the dot-path mapping', () => {
  const c = chooseCreateEventProvider(EMPTY_CREATE_EVENT_TICKETING, 'custom_rest');
  assert.equal(c.endpoint, '');
  assert.throws(() => buildCreateEventTicketingInput({ ...c, apiKey: 'k' }), /endpoint URL/);
  assert.throws(
    () => buildCreateEventTicketingInput({ ...c, apiKey: 'k', endpoint: 'http://tickets.example.com/x' }),
    /https/
  );
  const ok = buildCreateEventTicketingInput({ ...c, apiKey: 'k', endpoint: 'https://tickets.example.com/x' });
  assert.equal(ok?.custom_adapter_config?.response_mapping?.holder_name, 'data.holder.name');
  assert.equal(ok?.hmac_enabled, false);
});

test('Mock / Demo needs no endpoint or key', () => {
  const m = buildCreateEventTicketingInput(draft({ provider: 'mock' }));
  assert.deepEqual([m?.provider_type, m?.endpoint_url, m?.api_key, m?.secret_env_key], ['mock', '', null, null]);
});

test('Demo: Create New Event saves the ticketing config with the event', async () => {
  const admin = await apiClient.loginDemo('admin');
  const ticketing = buildCreateEventTicketingInput(
    draft({ provider: 'mock', passIds: 'kyuucon-presale-day1' })
  );
  const { event } = await apiClient.createEvent(
    { name: 'P15 Mock Ticketing Fest', description: '', min_stamp_spend_idr: 0, admin_void_pin: '1234', ticketing_verification: ticketing },
    admin.user.id
  );
  assert.equal(event.status, 'draft');
  assert.equal(event.ticketing_provider_type, 'mock');
  assert.equal(event.ticketing_enabled, true);
  const view = await apiClient.getTicketingConfig(event.id);
  assert.equal(view.provider_type, 'mock');
  assert.equal(view.enabled, true);
  assert.deepEqual(view.accepted_event_ids, ['kyuucon-presale-day1']);

  const plain = await apiClient.createEvent(
    { name: 'P15 Plain Fest', description: '', min_stamp_spend_idr: 0, admin_void_pin: '1234', ticketing_verification: null },
    admin.user.id
  );
  assert.equal(plain.event.ticketing_provider_type ?? null, null);
  assert.equal((await apiClient.getTicketingConfig(plain.event.id)).enabled, false);
});

test('Demo: an invalid ticketing config creates no event', async () => {
  const admin = await apiClient.loginDemo('admin');
  const name = 'P15 Rollback Fest';
  await expectHttp(422, () =>
    apiClient.createEvent(
      {
        name,
        description: '',
        min_stamp_spend_idr: 0,
        admin_void_pin: '1234',
        ticketing_verification: {
          enabled: true,
          provider_type: 'kyuucon_2026',
          endpoint_url: 'http://kyuucon.example/x',
          api_key: 'k',
          hmac_enabled: false,
          accepted_event_ids: [],
          requested_fields: null,
          custom_adapter_config: null,
          timeout_ms: 2500,
          failure_policy: 'strict',
        },
      },
      admin.user.id
    )
  );
  assert.equal(loadLocalDataset().events.filter((e) => e.name === name).length, 0);
});

test('Demo: Test Connection works before the event exists and logs nothing', async () => {
  const input = buildCreateEventTicketingInput(draft({ provider: 'mock' }));
  assert.ok(input);
  const logsBefore = loadDemoTicketingStore().logs.length;
  const ok = await apiClient.testDraftTicketingConfig('KYC26-VALID-0001', input);
  assert.equal(ok.valid, true);
  assert.equal(ok.status, 'VALID');
  assert.equal(ok.tested_saved_config, false);
  const unpaid = await apiClient.testDraftTicketingConfig('KYC26-UNPAID-0003', input);
  assert.equal(unpaid.valid, false);
  assert.equal(loadDemoTicketingStore().logs.length, logsBefore);
});
