// Phase 20: background work must not redraw the app. Nothing new means no
// render, a hidden tab does nothing, and Demo Mode saves in one write.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cloneSeedDataset, DEMO_STORE_KEY, flushLocalDataset, loadLocalDataset, mutateLocalDataset, saveLocalDataset } from '../services/api/localStore';
import { OfflineQueueManager } from '../features/sales/offlineQueue';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { lazyView, preloadWhenIdle } from './lazyView';
import { startVisibleInterval, type VisibilitySource } from './pageVisibility';
import { reuseUnchanged } from './structuralShare';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('reuseUnchanged: an equal answer is the old object, so React does not render', () => {
  const prev = cloneSeedDataset();
  assert.equal(reuseUnchanged(prev, structuredClone(prev)), prev);
});

test('reuseUnchanged: one changed row leaves every other row and table untouched', () => {
  const prev = cloneSeedDataset();
  const next = structuredClone(prev);
  next.tenant_events[2].event_sales_idr += 5_000;
  next.stamps.unshift({ ...next.stamps[0], id: 'new-stamp' });
  const merged = reuseUnchanged(prev, next);

  assert.deepEqual(merged, next);
  assert.equal(merged.users, prev.users);
  assert.equal(merged.transactions, prev.transactions);
  assert.notEqual(merged.tenant_events, prev.tenant_events);
  merged.tenant_events.forEach((row, i) => assert.equal(row === prev.tenant_events[i], i !== 2));
  // A row added in front does not make the ones after it look new.
  assert.equal(merged.stamps[1], prev.stamps[0]);
});

test('reuseUnchanged: removed rows, reordered rows and removed fields are changes', () => {
  const a = { id: 'a', n: 1 };
  const b = { id: 'b', n: 2 };
  assert.deepEqual(reuseUnchanged([a, b], [{ ...a }]), [a]);
  const reordered = reuseUnchanged([a, b], [{ ...b }, { ...a }]);
  assert.deepEqual([reordered[0] === b, reordered[1] === a], [true, true]);
  const prev: { id: string; n?: number } = a;
  assert.deepEqual(reuseUnchanged(prev, { id: 'a' }), { id: 'a' });
  assert.equal(reuseUnchanged<unknown>([1, 2], [1, 2, 3]) instanceof Array, true);
  assert.equal(reuseUnchanged<unknown>(null, a), a);
  assert.equal(reuseUnchanged<unknown>(a, null), null);
});

class FakePage implements VisibilitySource {
  hidden = false;
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', fn: () => void) {
    this.listeners.add(fn);
  }
  removeEventListener(_type: 'visibilitychange', fn: () => void) {
    this.listeners.delete(fn);
  }
  setHidden(hidden: boolean) {
    this.hidden = hidden;
    this.listeners.forEach((fn) => fn());
  }
  get watched() {
    return this.listeners.size;
  }
}

test('polling stops while the page is hidden and catches up once on return', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const page = new FakePage();
  let runs = 0;
  const stop = startVisibleInterval(() => (runs += 1), 15_000, page);
  t.mock.timers.tick(30_000);
  assert.equal(runs, 2);

  page.setHidden(true);
  t.mock.timers.tick(600_000);
  assert.equal(runs, 2, 'nothing for ten minutes in the background');

  page.setHidden(false);
  assert.equal(runs, 3);
  t.mock.timers.tick(15_000);
  assert.equal(runs, 4);

  stop();
  page.setHidden(true);
  page.setHidden(false);
  t.mock.timers.tick(60_000);
  assert.deepEqual([runs, page.watched], [4, 0]);
});

test('a page opened in the background starts polling when it is first seen', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const page = new FakePage();
  page.hidden = true;
  let runs = 0;
  const stop = startVisibleInterval(() => (runs += 1), 1_000, page);
  t.mock.timers.tick(10_000);
  assert.equal(runs, 0);
  page.setHidden(false);
  assert.equal(runs, 1);
  stop();
});

test('the sync heartbeat tells nobody when the queue is empty', async () => {
  const queue = new OfflineQueueManager();
  const states: string[] = [];
  const unsubscribe = queue.subscribe((snapshot) => void states.push(snapshot.badgeState));
  await wait(5);
  const atStart = states.length;
  const before = queue.getSnapshot();
  for (let i = 0; i < 5; i += 1) await queue.syncQueue(async () => ({ outcome: 'synced' }));
  await wait(5);
  assert.equal(states.length, atStart);
  assert.equal(queue.getSnapshot(), before);

  await queue.enqueueTransaction({
    eventId: 'e',
    tenantEventId: 'b',
    participantId: null,
    buyerQrCode: 'EV-TEST01',
    actualAmountIdr: 10_000,
    leaderboardAmountIdr: 10_000,
    multiplierApplied: 1,
    hitHiddenBounty: false,
    hiddenBountyBonusIdr: 0,
    isFlagged: false,
    flagReason: null,
    items: [],
  });
  await queue.syncQueue(async () => ({ outcome: 'synced' }));
  await wait(5);
  assert.ok(states.includes('syncing'));
  assert.equal(states.at(-1), 'synced');
  unsubscribe();
});

test('Demo Mode parses localStorage once and saves a burst of changes in one write', async () => {
  const browser = installFakeBrowser();
  try {
    saveLocalDataset(cloneSeedDataset());
    flushLocalDataset();
    browser.reopen();
    Object.assign(browser.calls, { getItem: 0, setItem: 0 });

    const first = loadLocalDataset();
    for (let i = 0; i < 50; i += 1) assert.equal(loadLocalDataset(), first);
    assert.equal(browser.calls.getItem, 1);

    for (let i = 0; i < 20; i += 1) {
      mutateLocalDataset((ds) => ({
        next: { ...ds, events: ds.events.map((e) => ({ ...e, description: `v${i}` })) },
        result: null,
      }));
    }
    assert.equal(browser.calls.setItem, 0, 'nothing is written on the spot');
    // Closing or hiding the page saves what is pending.
    browser.setHidden(true);
    assert.equal(browser.calls.setItem, 1);
    assert.match(browser.storage.get(DEMO_STORE_KEY)!, /"v19"/);

    mutateLocalDataset((ds) => ({ next: ds, result: null }));
    browser.setHidden(true);
    assert.equal(browser.calls.setItem, 1, 'an unchanged store is not written');

    saveLocalDataset({ ...loadLocalDataset() });
    await wait(500);
    assert.equal(browser.calls.setItem, 2, 'saved on its own after a moment');
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('lazyView: a view that is already downloaded renders without a loading flash', async () => {
  let downloads = 0;
  const View = lazyView(async () => {
    downloads += 1;
    return ({ name }: { name: string }) => createElement('p', null, name);
  });
  const render = () =>
    renderToStaticMarkup(createElement(Suspense, { fallback: 'Loading' }, createElement(View, { name: 'POS' })));
  assert.doesNotMatch(render(), /<p>POS<\/p>/);
  await View.preload();
  assert.equal(render(), '<p>POS</p>');
  await View.preload();
  assert.equal(downloads, 1);
});

test('lazyView: a failed download can be tried again', async () => {
  let online = false;
  const View = lazyView(async () => {
    if (!online) throw new Error('offline');
    return () => createElement('p', null, 'ok');
  });
  await assert.rejects(View.preload(), { name: 'ViewLoadError' });
  online = true;
  await View.preload();
  assert.equal(renderToStaticMarkup(createElement(View)), '<p>ok</p>');
});

test('idle downloads run one at a time, survive a failure and stop when cancelled', async () => {
  const log: string[] = [];
  const now = (run: () => void) => run();
  const load = (name: string, fails = false) => async () => {
    log.push(name);
    if (fails) throw new Error(name);
  };
  preloadWhenIdle([load('a', true), load('b')], now);
  assert.deepEqual(log, ['a']);
  await wait(5);
  assert.deepEqual(log, ['a', 'b']);
  const cancel = preloadWhenIdle([load('c'), load('d')], now);
  cancel();
  await wait(5);
  assert.deepEqual(log, ['a', 'b', 'c']);
});
