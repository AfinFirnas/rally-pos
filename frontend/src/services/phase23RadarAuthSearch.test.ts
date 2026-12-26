// Phase 23 in Demo Mode: booths without sales on the Floor Traffic Radar,
// forgot password, and the POS visitor search. Twin of
// backend/tests/test_phase23_db.py.
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider } from '../context/AppContext';
import { BRAND_IDS, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { computeFloorTraffic } from '../features/events/floorTraffic';
import { RadarTab } from '../features/events/pages/admin/RadarTab';
import type { BountyTools } from '../features/events/pages/admin/useBounties';
import {
  createVisitorSearcher,
  isFullVisitorCode,
  VISITOR_SEARCH_DEBOUNCE_MS,
  VISITOR_SEARCH_MAX_RESULTS,
  type VisitorSearchState,
} from '../features/events/visitorSearch';
import { ForgotPasswordStep, resetFormError } from '../features/identity/components/ForgotPasswordStep';
import { PasswordInput } from '../features/identity/components/PasswordInput';
import { EMPTY_OTP, pasteOtp } from '../features/identity/emailVerification';
import { AuthPage } from '../features/identity/pages/AuthPage';
import { SaleParties } from '../features/sales/components/SaleParties';
import { VisitorSearchResults } from '../features/sales/components/VisitorSearchBox';
import { withBounties } from '../testing/bountiesOn';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { ApiHttpError, apiClient, loadLocalDataset, setLocalSessionUserId } from './apiClient';
import { mutateLocalDataset } from './api/localStore';
import type { DemoSeedDataset, Event } from '../types/types';

const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const START = Date.parse('2026-12-03T10:00:00Z');
const BUYER_EMAIL = 'sora.aoi@demo.id';

const render = (element: ReactElement, at = '/auth') =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [at] }, createElement(AppProvider, null, element))
  ).replace(/\u00a0/g, ' ');

const change = (fn: (ds: DemoSeedDataset) => Partial<DemoSeedDataset>) =>
  mutateLocalDataset((prev) => ({ next: { ...prev, ...fn(prev) }, result: null }));

const refusedWith = (code: string) => (err: unknown) => {
  assert.ok(err instanceof ApiHttpError, String(err));
  assert.equal(err.code, code, err.message);
  return true;
};

beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  apiClient.resetLocalState();
});

// ---------------------------------------------------------------------------
// Floor Traffic Radar
// ---------------------------------------------------------------------------
const NO_BOUNTIES = {
  radarBooths: [],
  selectedColdBoothIds: [],
  toggleColdBoothSelection: () => {},
  handleActivateColdBounty: async () => {},
  handleClearColdBounty: async () => {},
} as unknown as BountyTools;

function newEvent(id: string): Event {
  const event = { ...loadLocalDataset().events.find((e) => e.id === EVENT)!, id, name: `Event ${id}` };
  change((ds) => ({ events: [...ds.events, event] }));
  return event;
}

function addBooth(eventId: string, tenantId: string, id = 'te-new') {
  change((ds) => ({
    tenant_events: [
      ...ds.tenant_events,
      {
        ...ds.tenant_events.find((te) => te.id === TENANT_EVENT_IDS.T01)!,
        id,
        tenant_id: tenantId,
        event_id: eventId,
        booth_number: 'B-01',
        event_sales_idr: 0,
        total_buyers: 0,
        unique_stamps_count: 0,
      },
    ],
  }));
}

const showRadar = (event: Event) =>
  render(createElement(RadarTab, { selectedEvent: event, bounties: NO_BOUNTIES, onOpenTickets: () => {} }));

test('radar: a registered booth without a sale is listed with zeros', async () => {
  const event = newEvent('quiet');
  addBooth('quiet', BRAND_IDS.KITSUNE);
  const { booths } = await apiClient.getFloorTraffic('quiet');
  assert.equal(booths.length, 1);
  const { order_count, unique_buyers, total_revenue_idr, last_sale_at, booth_number } = booths[0];
  assert.deepEqual([booth_number, order_count, unique_buyers, total_revenue_idr, last_sale_at], ['B-01', 0, 0, 0, null]);

  const html = showRadar(event);
  assert.match(html, /Kitsune Ink Studio/);
  assert.match(html, /0 sales · Cold/);
  assert.match(html, /No sales yet/);
  assert.doesNotMatch(html, /No tenant booths yet/);
});

test('radar: with bounties on, a booth can be picked for one', () => withBounties(() => {
  const event = newEvent('quiet');
  addBooth('quiet', BRAND_IDS.KITSUNE);
  assert.match(showRadar(event), /Select Kitsune Ink Studio/);
  assert.match(showRadar(event), /Trigger 30m Gold Bounty/);
}));

test("radar: an organizer's own booth is listed too, but cannot be boosted", async () => {
  const event = newEvent('hq');
  addBooth('hq', BRAND_IDS.EVENT_HQ);
  const { booths } = await apiClient.getFloorTraffic('hq');
  assert.deepEqual(booths.map((b) => b.is_organizer_booth), [true]);
  const html = showRadar(event);
  assert.match(html, /Organizer booth</);
  assert.match(html, /0 sales · Cold/);
  assert.doesNotMatch(html, /No tenant booths yet|type="checkbox"/);
});

test('radar: "No tenant booths yet" only when nobody registered', async () => {
  const event = newEvent('empty');
  assert.deepEqual((await apiClient.getFloorTraffic('empty')).booths, []);
  assert.match(showRadar(event), /No tenant booths yet/);
  await assert.rejects(apiClient.getFloorTraffic('no-such-event'), { status: 404 });
});

test('radar: a booth with only voided sales stays, with zero confirmed sales', async () => {
  change((ds) => ({
    transactions: ds.transactions.map((tx) =>
      tx.tenant_event_id === TENANT_EVENT_IDS.T08 ? { ...tx, status: 'voided' as const } : tx
    ),
  }));
  const { booths } = await apiClient.getFloorTraffic(EVENT);
  assert.equal(booths.length, 8);
  assert.equal(booths[0].tenant_event_id, TENANT_EVENT_IDS.T08);
  assert.deepEqual([booths[0].order_count, booths[0].total_revenue_idr, booths[0].last_sale_at], [0, 0, null]);
});

test('radar: coldest first, and the seed has a booth without sales', () => {
  const ds = loadLocalDataset();
  const active = computeFloorTraffic(ds, EVENT, new Map());
  const buyers = active.map((b) => b.unique_buyers);
  assert.deepEqual(buyers, [...buyers].sort((a, b) => a - b));
  const archived = computeFloorTraffic(ds, EVENT_IDS.ARCHIVED_CSF, new Map());
  assert.deepEqual([archived[0].booth_number, archived[0].order_count], ['AA-12', 0]);
});

// ---------------------------------------------------------------------------
// Forgot password
// ---------------------------------------------------------------------------
const signIn = (password: string) => apiClient.login({ email: 'fan23@demo.local', password });

async function signUpVerified() {
  const outcome = await apiClient.register({ email: 'fan23@demo.local', username: 'FanTwentyThree', password: 'old-pass-123' });
  if (outcome.kind !== 'verify' || !outcome.pending.demoCode) throw new Error('no code');
  await apiClient.verifyEmailOtp(outcome.pending, outcome.pending.demoCode);
  mock.timers.setTime(START + 61_000);
}

const reset = (code: string, newPassword = 'new-pass-456', email = 'fan23@demo.local') =>
  apiClient.resetPassword({ email, code, newPassword });
const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');

test('reset: the code sets the new password, once', async () => {
  await signUpVerified();
  const sent = await apiClient.forgotPassword(' Fan23@Demo.local ');
  assert.match(sent.demoCode ?? '', /^\d{6}$/);
  assert.equal(sent.resendAtMs, Date.now() + 60_000);

  // Pasted from the email, into any box.
  const { digits } = pasteOtp(EMPTY_OTP, 2, `Your code: ${sent.demoCode}`);
  assert.equal(resetFormError(digits, 'new-pass-456', 'new-pass-456'), null);
  assert.match((await reset(digits.join(''))).message, /password has been changed/);

  await assert.rejects(signIn('old-pass-123'), /Incorrect email or password/);
  assert.equal((await signIn('new-pass-456')).kind, 'session');
  await assert.rejects(reset(sent.demoCode!), refusedWith('OTP_INVALID'));
});

test('reset: an unknown email gets the same answer, cooldown and refusal', async () => {
  const known = await apiClient.forgotPassword(BUYER_EMAIL);
  const unknown = await apiClient.forgotPassword('nobody@demo.local');
  assert.equal(unknown.message, known.message);
  assert.equal(unknown.resendAtMs, known.resendAtMs);
  assert.equal(unknown.demoCode, undefined);
  for (const email of [BUYER_EMAIL, 'nobody@demo.local']) {
    await assert.rejects(apiClient.forgotPassword(email), refusedWith('OTP_COOLDOWN'));
  }
  const refusals = await Promise.all(
    [BUYER_EMAIL, 'nobody@demo.local'].map((email) =>
      reset(wrongFor(known.demoCode!), 'new-pass-456', email).catch((err: ApiHttpError) => `${err.status} ${err.message}`)
    )
  );
  assert.equal(refusals[0], refusals[1]);
});

test('reset: five wrong tries lock the code, ten minutes end it', async () => {
  const { demoCode } = await apiClient.forgotPassword(BUYER_EMAIL);
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(reset(wrongFor(demoCode!), 'new-pass-456', BUYER_EMAIL), refusedWith('OTP_INVALID'));
  }
  await assert.rejects(reset(demoCode!, 'new-pass-456', BUYER_EMAIL), refusedWith('OTP_INVALID'));

  mock.timers.setTime(START + 60_000);
  const next = await apiClient.forgotPassword(BUYER_EMAIL);
  mock.timers.setTime(START + 60_000 + 10 * 60_000);
  await assert.rejects(reset(next.demoCode!, 'new-pass-456', BUYER_EMAIL), refusedWith('OTP_INVALID'));
});

test('reset and verification codes do not replace each other', async () => {
  const outcome = await apiClient.register({ email: 'fan23@demo.local', username: 'FanTwentyThree', password: 'old-pass-123' });
  if (outcome.kind !== 'verify') throw new Error('no code');
  await assert.rejects(reset(outcome.pending.demoCode!), refusedWith('OTP_INVALID'));

  mock.timers.setTime(START + 60_000);
  const { demoCode } = await apiClient.forgotPassword('fan23@demo.local');
  if (demoCode !== outcome.pending.demoCode) {
    await assert.rejects(apiClient.verifyEmailOtp(outcome.pending, demoCode!), refusedWith('OTP_INVALID'));
  }
  // The inbox is proven, so the account counts as verified and can sign in.
  await reset(demoCode!);
  assert.equal((await signIn('new-pass-456')).kind, 'session');
});

test('reset form: says what is missing', () => {
  const digits = [...'012345'];
  assert.match(resetFormError(EMPTY_OTP, 'long-enough', 'long-enough')!, /all 6 digits/);
  assert.match(resetFormError(digits, 'short', 'short')!, /at least 8/);
  assert.match(resetFormError(digits, 'x'.repeat(129), 'x'.repeat(129))!, /at most 128/);
  assert.match(resetFormError(digits, 'long-enough', 'long-enougH')!, /do not match/);
});

test('reset screens: email first, then code, passwords and the countdown', () => {
  const step = (request?: { email: string; resendAtMs: number; demoCode?: string }) =>
    render(
      createElement(ForgotPasswordStep, { initialEmail: 'a@b.id', onBack: () => {}, onDone: () => {}, initialRequest: request })
    );
  const first = step();
  assert.match(first, /id="forgot-email"[^>]*value="a@b\.id"/);
  assert.match(first, /Send Reset Code/);

  const second = step({ email: 'a@b.id', resendAtMs: START + 42_000, demoCode: '012345' });
  assert.equal(second.match(/aria-label="Digit \d"/g)?.length, 6);
  assert.match(second, /Your code is.*012345/);
  assert.match(second, /Resend code in 0?0:42/);
  assert.equal(second.match(/aria-label="Show password"/g)?.length, 2);
  assert.match(step({ email: 'a@b.id', resendAtMs: START }), />Resend code</);
  // Nothing on the screen may claim that the address has an account.
  assert.match(step({ email: 'a@b.id', resendAtMs: START }), /if this address has a demo account/);
});

test('sign-in links to the reset; every password can be shown', () => {
  const login = render(createElement(AuthPage));
  assert.match(login, /Forgot password\?/);
  assert.match(login, /aria-label="Show password"/);
  const register = render(createElement(AuthPage), '/auth?mode=register');
  assert.doesNotMatch(register, /Forgot password\?/);
  assert.match(register, /aria-label="Show password"/);

  const field = (initiallyVisible: boolean) =>
    renderToStaticMarkup(
      createElement(PasswordInput, { id: 'p', label: 'P', value: 's3cret', onChange: () => {}, autoComplete: 'new-password', initiallyVisible })
    );
  assert.match(field(false), /<input id="p" type="password"/);
  assert.match(field(false), /<button type="button" aria-label="Show password"/);
  assert.match(field(true), /<input id="p" type="text"/);
  assert.match(field(true), /aria-label="Hide password"/);
});

// ---------------------------------------------------------------------------
// QRIS modal
// ---------------------------------------------------------------------------
test('QRIS modal names the booth and the buyer, never "To:" twice', () => {
  const html = renderToStaticMarkup(createElement(SaleParties, { boothName: 'RetaLOL', buyerName: 'Walk-Up' }));
  assert.match(html, /Booth:<\/dt><dd[^>]*>RetaLOL</);
  assert.match(html, /Buyer:<\/dt><dd[^>]*>Walk-Up</);
  assert.doesNotMatch(html, /To:/);
  const terminal = readFileSync(path.resolve('src/features/sales/components/MerchantPosTerminal.tsx'), 'utf8');
  assert.match(terminal, /<SaleParties/);
  assert.doesNotMatch(terminal, />\s*To:/);
});

// ---------------------------------------------------------------------------
// POS visitor search
// ---------------------------------------------------------------------------
test('search: nothing is asked under 3 characters, once after a pause at 3 or more', async () => {
  const asked: string[] = [];
  let state: VisitorSearchState = { status: 'idle' };
  const searcher = createVisitorSearcher(
    async (query) => {
      asked.push(query);
      return [];
    },
    (next) => (state = next)
  );
  for (const text of ['c', ' cl ']) {
    searcher.update(text);
    mock.timers.tick(5_000);
    assert.equal(state.status, 'short');
  }
  assert.deepEqual(asked, []);

  for (const text of ['cla', 'clay', 'clayn']) {
    searcher.update(text);
    mock.timers.tick(VISITOR_SEARCH_DEBOUNCE_MS - 1);
  }
  assert.deepEqual(asked, []);
  mock.timers.tick(1);
  assert.deepEqual(asked, ['clayn']);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(state, { status: 'done', query: 'clayn', results: [] });

  // A whole code is looked up, not searched.
  searcher.update('ev-9x4k2m');
  mock.timers.tick(5_000);
  assert.deepEqual(state, { status: 'code', code: 'EV-9X4K2M' });
  assert.equal(asked.length, 1);
});

test('search: a slow answer to older text never replaces a newer one', async () => {
  const waiting = new Map<string, () => void>();
  const states: VisitorSearchState[] = [];
  const searcher = createVisitorSearcher(
    (query) => new Promise((resolve) => waiting.set(query, () => resolve([]))),
    (next) => states.push(next)
  );
  for (const text of ['sor', 'sora']) {
    searcher.update(text);
    mock.timers.tick(VISITOR_SEARCH_DEBOUNCE_MS);
  }
  waiting.get('sora')!();
  waiting.get('sor')!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(states.filter((s) => s.status === 'done').map((s) => s.status === 'done' && s.query), ['sora']);
});

test('search: Demo Mode answers with the same rules as the server', async (t) => {
  // The signed-in user is remembered in localStorage.
  installFakeBrowser();
  t.after(() => delete (globalThis as { window?: unknown }).window);
  apiClient.resetLocalState();
  const names = async (q: string) => (await apiClient.searchVisitorsForPos(EVENT, q)).results.map((r) => r.username);
  setLocalSessionUserId(USER_IDS.MERCHANT_01);
  assert.deepEqual(await names('c'), []);
  assert.deepEqual(await names('so '), []);
  assert.deepEqual(await names('sor'), ['SoraAoi']);
  assert.deepEqual(await names('ev-9'), [], 'part of a code');
  assert.deepEqual(await names('ev-9x4k2m'), ['RizkyPratama'], 'a whole code');
  assert.equal((await apiClient.searchVisitorsForPos(EVENT, 'sor')).results[0].participant.qr_code, '');

  change((ds) => ({ users: ds.users.map((u) => (u.username === 'SoraAoi' ? { ...u, anonymous_leaderboard: true } : u)) }));
  assert.deepEqual(await names('sor'), [], 'anonymous');
  setLocalSessionUserId(USER_IDS.ADMIN);
  assert.deepEqual(await names('sor'), ['SoraAoi']);
  assert.deepEqual(await names('ev-9x'), ['RizkyPratama']);

  change((ds) => ({ users: ds.users.map((u, i) => ({ ...u, username: `Clone${i}` })) }));
  assert.equal((await names('clone')).length, VISITOR_SEARCH_MAX_RESULTS);
});

test('search list: hint, code, results and nothing found', async () => {
  const show = (state: VisitorSearchState) =>
    renderToStaticMarkup(createElement(VisitorSearchResults, { state, onPick: () => {} }));
  assert.equal(show({ status: 'idle' }), '');
  assert.match(show({ status: 'short' }), /Type at least 3 characters or scan QR/);
  assert.match(show({ status: 'code', code: 'EV-9X4K2M' }), /<button[^>]*>.*EV-9X4K2M/);
  assert.match(show({ status: 'done', query: 'zzz', results: [] }), /No visitor found/);
  const { results } = await apiClient.searchVisitorsForPos(EVENT, 'sor');
  assert.match(show({ status: 'done', query: 'sor', results }), /<button[^>]*>.*SoraAoi/);
  assert.equal(isFullVisitorCode('EV-9X4K2M7'), false);
  assert.equal(isFullVisitorCode(' rp-0123456789ab '), true);
});
