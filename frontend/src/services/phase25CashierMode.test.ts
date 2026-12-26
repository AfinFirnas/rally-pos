// Phase 25: Cashier Mode in Demo Mode and the locked workspace's pages. The
// server's own rules: backend/tests/test_phase25_cashier_mode_db.py.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { CashierGate, preloadPageFor } from '../App';
import { AppProvider, useApp, useSession } from '../context/AppContext';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { CASHIER_PATH, formatWait, lockFromToken, storedCashierLock } from '../features/cashier/cashierLock';
import { LockCashierForm } from '../features/cashier/components/LockCashierModal';
import { UnlockCashierForm } from '../features/cashier/components/UnlockCashierModal';
import { demoUnlockWithPin } from '../features/cashier/demoCashier';
import { cashierApi } from '../features/cashier/cashierApi';
import { CashierWorkspacePage } from '../features/cashier/pages/CashierWorkspacePage';
import { SupporterList } from '../features/sales/components/SupporterList';
import { MerchantPosTerminal } from '../features/sales/components/MerchantPosTerminal';
import { findBoothById } from '../lib/booths';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { setLocalSessionUserId } from './api/authStorage';
import { ApiHttpError, apiClient, loadLocalDataset, saveLocalDataset } from './apiClient';

const browser = installFakeBrowser();
const EVENT_ID = EVENT_IDS.ACTIVE_COMIFURO;
const BOOTH_ID = TENANT_EVENT_IDS.T01;
const BRAND = DEMO_SEED_DATA.tenants.find(
  (t) => t.id === DEMO_SEED_DATA.tenant_events.find((te) => te.id === BOOTH_ID)!.tenant_id
)!;
const OWNER = BRAND.owner_user_id;
const PIN = '4826';

const refused = (status: number, code: string) => (err: unknown) =>
  err instanceof ApiHttpError && err.status === status && err.code === code;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/ /g, ' ').replace(/\s+/g, ' ');

beforeEach(() => {
  apiClient.resetLocalState();
  setLocalSessionUserId(OWNER);
});

/** What the app shows at this address, with "the full app" standing for every normal page. */
function openAt(path: string): string {
  return renderToStaticMarkup(
    createElement(
      AppProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(CashierGate, null, createElement('p', null, 'the full app'))
      )
    )
  );
}

// ---------------------------------------------------------------------------
// Locking and unlocking (Demo Mode twin of the server)
// ---------------------------------------------------------------------------

test('locking needs four digits and a booth at the event', async () => {
  for (const pin of ['', '123', '12345', '12a4', '１２３４']) {
    await assert.rejects(cashierApi.lockCashierMode(EVENT_ID, pin), (err) => err instanceof ApiHttpError && err.status === 422);
  }
  setLocalSessionUserId(USER_IDS.BUYER_01);
  await assert.rejects(cashierApi.lockCashierMode(EVENT_ID, PIN), refused(403, 'CASHIER_BOOTH_REQUIRED'));
  assert.equal(storedCashierLock(), null);
});

test('the lock names its booth, outlives a reload and never shows its PIN', async () => {
  const { cashier } = await cashierApi.lockCashierMode(EVENT_ID, PIN);
  assert.equal(cashier.event_id, EVENT_ID);
  assert.equal(cashier.booth_id, BOOTH_ID);
  assert.equal(cashier.brand_name, BRAND.brand_name);
  assert.ok(!JSON.stringify(cashier).includes(PIN));

  browser.reopen();
  assert.deepEqual(storedCashierLock(), cashier);
  assert.deepEqual((await apiClient.getSession()).cashier, cashier);
});

test('a wrong PIN counts down, five start a 60-second wait, the right one unlocks', async () => {
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  const start = 1_800_000_000_000;
  for (const left of ['4 tries', '3 tries', '2 tries', '1 try']) {
    assert.throws(
      () => demoUnlockWithPin('0000', start),
      (err) => refused(403, 'CASHIER_PIN_INVALID')(err) && (err as Error).message === `Wrong PIN. ${left} left.`
    );
  }
  assert.throws(() => demoUnlockWithPin('0000', start), refused(429, 'CASHIER_PIN_COOLDOWN'));
  // Even the right PIN waits, and the wait counts down.
  assert.throws(
    () => demoUnlockWithPin(PIN, start + 45_000),
    (err) => err instanceof ApiHttpError && err.details?.retry_after_seconds === 15
  );
  // Afterwards there are five fresh tries.
  assert.throws(() => demoUnlockWithPin('0000', start + 60_000), /4 tries left/);
  assert.ok(storedCashierLock());
  demoUnlockWithPin(PIN, start + 60_000);
  assert.equal(storedCashierLock(), null);
});

test('the account password unlocks too, also during the wait', async () => {
  const dataset = loadLocalDataset();
  saveLocalDataset({
    ...dataset,
    users: dataset.users.map((u) => (u.id === OWNER ? { ...u, password_hash: 'DEMO_PW_booth-secret' } : u)),
  });
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  for (let i = 0; i < 5; i += 1) await assert.rejects(cashierApi.unlockCashierMode({ pin: '0000' }));
  await assert.rejects(cashierApi.unlockCashierMode({ pin: PIN }), refused(429, 'CASHIER_PIN_COOLDOWN'));
  await assert.rejects(cashierApi.unlockCashierMode({ password: 'a guess' }), refused(403, 'CASHIER_PASSWORD_INVALID'));
  assert.ok(storedCashierLock());

  const { user } = await cashierApi.unlockCashierMode({ password: 'booth-secret' });
  assert.equal(user.id, OWNER);
  assert.equal(storedCashierLock(), null);
});

test('an account without a password is told so', async () => {
  const dataset = loadLocalDataset();
  saveLocalDataset({
    ...dataset,
    users: dataset.users.map((u) => (u.id === OWNER ? { ...u, password_hash: 'OAUTH_KYUUCON' } : u)),
  });
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  await assert.rejects(cashierApi.unlockCashierMode({ password: 'anything' }), refused(400, 'CASHIER_NO_PASSWORD'));
  const form = createElement(UnlockCashierForm, {
    onUnlock: async () => undefined,
    hasPassword: false,
    isDemoMode: false,
    startWith: 'password',
  });
  const html = renderToStaticMarkup(form);
  assert.match(html, /no password yet/);
  assert.doesNotMatch(html, /<input/);
});

test('resetting the demo ends the lock', async () => {
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  apiClient.resetLocalState();
  assert.equal(storedCashierLock(), null);
});

// ---------------------------------------------------------------------------
// The route guard
// ---------------------------------------------------------------------------

test('unlocked, every page opens as before', () => {
  assert.match(openAt('/profile'), /the full app/);
  assert.match(openAt(`/event/${EVENT_ID}?tab=merchant_analytics`), /the full app/);
});

test('locked, every other address leads to the cashier workspace', async () => {
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  const addresses = ['/', '/profile', '/events', '/settings', '/organizer', '/admin', '/analytics', '/auth', `/event/${EVENT_ID}`];
  for (const address of addresses) {
    let answer: ReactElement | null = null;
    const Probe = ({ children }: { children?: ReactNode }) => {
      answer = CashierGate({ children }) as ReactElement;
      return null;
    };
    renderToStaticMarkup(
      createElement(
        AppProvider,
        null,
        createElement(MemoryRouter, { initialEntries: [address] }, createElement(Probe, null, 'the full app'))
      )
    );
    const { to, replace } = (answer as unknown as ReactElement<{ to: string; replace: boolean }>).props;
    assert.deepEqual({ to, replace }, { to: CASHIER_PATH, replace: true }, address);
    assert.doesNotMatch(openAt(address), /the full app/, address);
  }
});

test('locked, the signed-in account has no organizer rights in the app', async () => {
  const dataset = loadLocalDataset();
  saveLocalDataset({
    ...dataset,
    user_role_assignments: [
      ...dataset.user_role_assignments,
      { ...dataset.user_role_assignments[0], id: 'organizer-too', user_id: OWNER, user_type_code: 'organizer', event_id: null },
    ],
  });
  const roles = () => {
    let seen: readonly string[] = [];
    const Probe = () => {
      seen = useSession().currentUser?.roles ?? [];
      return null;
    };
    renderToStaticMarkup(createElement(AppProvider, null, createElement(Probe)));
    return seen;
  };
  assert.ok(roles().includes('organizer'));
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  assert.ok(!roles().includes('organizer'));
  assert.ok(roles().includes('merchant'));
});

// ---------------------------------------------------------------------------
// The locked workspace
// ---------------------------------------------------------------------------

test('the workspace has three tabs, the booth name and Unlock, and nothing of the full app', async () => {
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  preloadPageFor(CASHIER_PATH);
  const html = renderToStaticMarkup(
    createElement(
      AppProvider,
      null,
      createElement(
        MemoryRouter,
        { initialEntries: [CASHIER_PATH] },
        createElement(CashierWorkspacePage, { lock: storedCashierLock()! })
      )
    )
  );
  const page = text(html);
  assert.ok(page.includes(`Cashier Mode &middot; ${BRAND.brand_name}`) || page.includes(`Cashier Mode · ${BRAND.brand_name}`), page.slice(0, 200));
  const navs = html.match(/<nav[\s\S]*?<\/nav>/g) ?? [];
  assert.equal(navs.length, 2); // top tabs and the phone's bottom bar
  for (const nav of navs) assert.equal(text(nav).trim(), 'POS Orders Perks');
  assert.match(page, /Unlock/);
  for (const hidden of ['My Collection', 'Sign Out', 'Visitor | Tenant', 'Analytics', 'Booth Setup', 'Leaderboard', 'Meetups', 'Export CSV', 'Fanmeet']) {
    assert.ok(!page.includes(hidden), hidden);
  }
});

function terminal(cashierView?: 'pos' | 'orders'): string {
  const Terminal = () => {
    const { dataset, updateDataset } = useApp();
    return createElement(MerchantPosTerminal, {
      event: dataset.events.find((e) => e.id === EVENT_ID)!,
      booth: findBoothById(dataset, BOOTH_ID)!,
      dataset,
      onDatasetChange: updateDataset,
      cashierView,
    });
  };
  return renderToStaticMarkup(createElement(AppProvider, null, createElement(MemoryRouter, null, createElement(Terminal))));
}

test('POS shows no orders, Orders shows no count or total, and the full console keeps both', () => {
  assert.doesNotMatch(text(terminal('pos')), /Recent Orders|Order Feed/);
  const orders = text(terminal('orders'));
  assert.match(orders, /Recent Orders/);
  assert.doesNotMatch(orders, /Order Feed|\d+ orders/);
  const full = text(terminal());
  assert.match(full, /Booth Live Order Feed \(\s*\d+ orders/);
  assert.doesNotMatch(full, /Recent Orders/);
});

test('Perks: the locked board has ranks, names, tiers and perks but no totals', async () => {
  const before = await apiClient.getBoothSupporters(BOOTH_ID, 'event', OWNER);
  assert.ok(before.settings && before.supporters[0].total_spend_idr! > 0);

  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  const locked = await apiClient.getBoothSupporters(BOOTH_ID, 'event', OWNER);
  assert.equal(locked.settings, null);
  assert.deepEqual(locked.supporters.map((s) => [s.rank, s.user_id]), before.supporters.map((s) => [s.rank, s.user_id]));
  for (const s of locked.supporters) {
    assert.deepEqual([s.total_spend_idr, s.transaction_count, s.items_count], [null, null, null]);
  }

  const list = (supporters: typeof locked.supporters) =>
    text(
      renderToStaticMarkup(
        createElement(SupporterList, {
          scope: 'event',
          supporters,
          tiers: [],
          failed: false,
          savingUserId: null,
          onPerkChange: async () => true,
        })
      )
    );
  assert.match(list(before.supporters), /Rp/);
  const shown = list(locked.supporters);
  assert.doesNotMatch(shown, /Rp|\d+ orders?|\d+ items?|NaN|null/);
  assert.match(shown, /Perk Claimed/);
  assert.ok(shown.includes(locked.supporters[0].display_name));

  // The helper can still hand out a perk.
  const saved = await apiClient.updateSupporterPerk(
    BOOTH_ID, locked.supporters[0].user_id, 'event', { perk_claimed: true, perk_note: 'Gave the sticker' }, OWNER
  );
  assert.equal(saved.perk_claimed, true);
});

test('voiding a sale needs the PIN while locked, also for an organizer', async () => {
  const dataset = loadLocalDataset();
  const tx = dataset.transactions.find((t) => t.tenant_event_id === BOOTH_ID && t.status === 'completed')!;
  setLocalSessionUserId(USER_IDS.ADMIN);
  saveLocalDataset({
    ...dataset,
    tenants: dataset.tenants.map((t) => (t.id === BRAND.id ? { ...t, owner_user_id: USER_IDS.ADMIN } : t)),
  });
  await cashierApi.lockCashierMode(EVENT_ID, PIN);
  const without = { transaction_id: tx.id, provided_admin_pin: '' } as Parameters<typeof apiClient.reversePosTransaction>[0];
  await assert.rejects(apiClient.reversePosTransaction(without, USER_IDS.ADMIN));
  await cashierApi.unlockCashierMode({ pin: PIN });
  await apiClient.reversePosTransaction(without, USER_IDS.ADMIN);
});

// ---------------------------------------------------------------------------
// The two dialogs
// ---------------------------------------------------------------------------

test('Lock Cashier Mode says what stays open and what gets locked', () => {
  const html = renderToStaticMarkup(createElement(LockCashierForm, { onLock: async () => undefined }));
  const page = text(html).replace(/&amp;/g, '&');
  assert.match(page, /Stays open POS Orders Perk Claimed Gets locked Analytics Booth Setup & QRIS Profile & Settings/);
  assert.match(html, /<button type="submit" disabled=""[^>]*>[\s\S]*Lock Device/);
  for (let digit = 0; digit <= 9; digit += 1) assert.match(html, new RegExp(`<button type="button"[^>]*>${digit}</button>`));
  // A browser never offers to save the PIN for the helper.
  assert.doesNotMatch(html, /type="password"/);
});

test('Unlock offers the account password, and Demo Mode explains itself', () => {
  const form = (startWith: 'pin' | 'password', isDemoMode: boolean) =>
    renderToStaticMarkup(
      createElement(UnlockCashierForm, { onUnlock: async () => undefined, hasPassword: true, isDemoMode, startWith })
    );
  assert.match(form('pin', false), /Forgot PIN\? Unlock with account password/);
  assert.doesNotMatch(form('pin', false), /Demo Mode/);
  assert.match(text(form('pin', true)), /Demo Mode: use the PIN you chose when locking/);
  const password = form('password', false);
  assert.match(password, /type="password"/);
  assert.match(password, /autoComplete="new-password"/i);
  assert.match(password, /Use the 4-digit PIN instead/);
});

test('small helpers', () => {
  assert.deepEqual([0, 9.2, 60, 125].map(formatWait), ['0:00', '0:10', '1:00', '2:05']);
  for (const token of [null, '', 'local-jwt-x', 'a.b.c', `x.${btoa('{"sub":"u"}')}.y`]) assert.equal(lockFromToken(token), null);
});
