// Phase 25 against a backend: the lock is read from the session the server
// issued, and Demo Mode never steps in for a server that cannot be reached.
import { fakeBackend } from '../testing/liveApi';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { CashierGate } from '../App';
import { AppProvider } from '../context/AppContext';
import { DEMO_SEED_DATA, EVENT_IDS } from '../db/seed';
import { cashierApi } from '../features/cashier/cashierApi';
import { storedCashierLock, watchCashierLock } from '../features/cashier/cashierLock';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { getAuthToken, setAuthToken } from './api/authStorage';
import { ApiHttpError, apiClient } from './apiClient';

installFakeBrowser();

const EVENT_ID = EVENT_IDS.ACTIVE_COMIFURO;
const BRAND_ID = DEMO_SEED_DATA.tenants[0].id;
const USER = { id: DEMO_SEED_DATA.tenants[0].owner_user_id, username: 'seller' };
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (claims: object) => `${part({ alg: 'HS256' })}.${part({ sub: USER.id, ...claims })}.signature`;
const FULL = token({});
const LOCKED = token({
  cashier_mode: true,
  cashier_lock_id: 'lock-1',
  cashier_event_id: EVENT_ID,
  cashier_brand_id: BRAND_ID,
});
const CASHIER = {
  event_id: EVENT_ID,
  event_name: 'Comifuro',
  brand_id: BRAND_ID,
  brand_name: 'Aki Prints',
  booth_id: 'booth-1',
  booth_number: 'A-01',
  locked_at: '2026-12-27T03:00:00Z',
};
const failWith = (status: number, code: string, more: object = {}) => () => ({
  status,
  body: { error: 'No.', message: 'No.', code, ...more },
});

beforeEach(() => {
  apiClient.resetLocalState();
  setAuthToken(FULL);
});

test('locking swaps the session for one of this booth only, unlocking swaps it back', async () => {
  let calls = fakeBackend(() => ({ body: { token: LOCKED, user: USER, cashier: CASHIER } }));
  assert.equal(storedCashierLock(), null);
  assert.deepEqual((await cashierApi.lockCashierMode(EVENT_ID, '4826')).cashier, CASHIER);
  assert.deepEqual(calls.map(({ method, path, body }) => ({ method, path, body })), [
    { method: 'POST', path: '/api/auth/cashier-lock', body: { event_id: EVENT_ID, pin: '4826' } },
  ]);
  assert.equal(getAuthToken(), LOCKED);
  assert.equal(storedCashierLock()?.event_id, EVENT_ID);
  assert.equal(storedCashierLock()?.brand_id, BRAND_ID);

  calls = fakeBackend(() => ({ body: { token: FULL, user: USER } }));
  await cashierApi.unlockCashierMode({ pin: '4826' });
  assert.deepEqual(calls[0].body, { pin: '4826' });
  assert.equal(calls[0].authorization, `Bearer ${LOCKED}`);
  assert.equal(getAuthToken(), FULL);
  assert.equal(storedCashierLock(), null);

  setAuthToken(LOCKED);
  await cashierApi.unlockCashierMode({ password: 'my password' });
  assert.deepEqual(calls[1].body, { password: 'my password' });
});

test('a refused PIN or password keeps the device locked', async () => {
  setAuthToken(LOCKED);
  const answers = [
    failWith(403, 'CASHIER_PIN_INVALID', { attempts_left: 4 }),
    failWith(429, 'CASHIER_PIN_COOLDOWN', { retry_after_seconds: 60 }),
    failWith(403, 'CASHIER_PASSWORD_INVALID'),
  ];
  for (const answer of answers) {
    fakeBackend(answer);
    await assert.rejects(cashierApi.unlockCashierMode({ pin: '0000' }), (err) => err instanceof ApiHttpError);
    assert.equal(getAuthToken(), LOCKED);
  }
  fakeBackend(answers[1]);
  await assert.rejects(
    cashierApi.unlockCashierMode({ pin: '0000' }),
    (err) => err instanceof ApiHttpError && err.details?.retry_after_seconds === 60
  );
});

test('an ended session is forgotten: the owner signs in again', async () => {
  setAuthToken(LOCKED);
  fakeBackend(failWith(401, 'UNAUTHENTICATED'));
  await assert.rejects(cashierApi.unlockCashierMode({ pin: '4826' }), (err) => err instanceof ApiHttpError && err.status === 401);
  assert.equal(getAuthToken(), null);
  assert.equal(storedCashierLock(), null);
});

test('without the server nothing locks and nothing unlocks', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(cashierApi.lockCashierMode(EVENT_ID, '4826'), (err) => err instanceof ApiHttpError && err.status === 503);
  assert.equal(getAuthToken(), FULL);
  setAuthToken(LOCKED);
  for (const secret of [{ pin: '4826' }, { password: 'anything' }]) {
    await assert.rejects(cashierApi.unlockCashierMode(secret), (err) => err instanceof ApiHttpError && err.status === 503);
  }
  assert.ok(storedCashierLock());
});

test('a reload is locked from its first paint, before the server has answered', () => {
  const firstPaint = (path: string) =>
    renderToStaticMarkup(
      createElement(
        AppProvider,
        null,
        createElement(MemoryRouter, { initialEntries: [path] }, createElement(CashierGate, null, 'the full app'))
      )
    );
  assert.match(firstPaint('/profile'), /the full app/);
  setAuthToken(LOCKED);
  assert.doesNotMatch(firstPaint('/profile'), /the full app/);
});

test('a page left open in another tab notices the lock', () => {
  const listeners = new Map<string, () => void>();
  const target = window as unknown as { addEventListener: (type: string, fn: () => void) => void };
  const original = target.addEventListener;
  target.addEventListener = (type, fn) => void listeners.set(type, fn);
  (globalThis as { document?: unknown }).document ??= { addEventListener() {}, removeEventListener() {} };
  let reloads = 0;
  watchCashierLock(() => null, () => (reloads += 1));
  target.addEventListener = original;

  listeners.get('storage')!();
  assert.equal(reloads, 0);
  setAuthToken(LOCKED);
  listeners.get('storage')!();
  listeners.get('pageshow')!(); // Back revived a page from before the lock
  assert.equal(reloads, 2);
});
