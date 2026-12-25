// Phase 20: the event leaderboard counts exact Rupiah, and one total is shown
// everywhere. Demo Mode twin of backend/tests/test_phase20_event_standings.py
// and test_phase20_rupiah_db.py.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { EventLeaderboardPanel } from '../components/event/EventLeaderboardPanel';
import { AppProvider, useApp } from '../context/AppContext';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { EventHubPage } from '../features/events/pages/EventHubPage';
import {
  buildLeaderboardEntries,
  canRankEvent,
  computeLeaderboardStanding,
  eventSpendIdr,
} from '../features/sales/eventStandings';
import { formatIdr } from '../features/sales/ledgerEngine';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { DemoSeedDataset, LeaderboardEntry } from '../types/types';
import { apiClient, loadLocalDataset, saveLocalDataset } from './apiClient';
import { setLocalSessionUserId } from './api/authStorage';
import { cloneSeedDataset, DEMO_STORE_KEY, flushLocalDataset } from './api/localStore';

const browser = installFakeBrowser();
const OLD_STORE_KEY = 'rallypos_demo_dataset_v1';

// React's server renderer warns about the router's layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO)!;
const BOOTH = TENANT_EVENT_IDS.T01;
const OTHER_BOOTH = TENANT_EVENT_IDS.T02;
const OWNER = DEMO_SEED_DATA.tenants.find(
  (t) => t.id === DEMO_SEED_DATA.tenant_events.find((te) => te.id === BOOTH)!.tenant_id
)!.owner_user_id;

beforeEach(() => {
  browser.storage.clear();
  browser.reopen();
  saveLocalDataset(cloneSeedDataset());
});

const passOf = (userId: string, ds: DemoSeedDataset = loadLocalDataset()) =>
  ds.event_participants.find((p) => p.event_id === EVENT.id && p.user_id === userId)!;

const paidBy = (participantId: string, ds: DemoSeedDataset = loadLocalDataset()) =>
  ds.transactions
    .filter((tx) => tx.participant_id === participantId && tx.status === 'completed')
    .reduce((sum, tx) => sum + tx.actual_amount_idr, 0);

function standingOf(userId: string) {
  const ds = loadLocalDataset();
  return computeLeaderboardStanding(buildLeaderboardEntries(ds, EVENT.id, () => 'x'), passOf(userId).id);
}

let seq = 0;
function sell(buyerQr: string | null, amount: number, booth: string = BOOTH) {
  seq += 1;
  return apiClient.processPosCheckout(
    {
      client_tx_id: `tx-p20-${seq}`,
      event_id: EVENT.id,
      tenant_event_id: booth,
      buyer_qr_code: buyerQr,
      actual_amount_idr: amount,
      items: null,
    },
    OWNER
  );
}

const voidSale = (transactionId: string) =>
  apiClient.reversePosTransaction(
    { transaction_id: transactionId, admin_void_pin: EVENT.admin_void_pin },
    OWNER
  );

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function entry(id: string, total: number, extra: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    participant_id: id,
    event_id: EVENT.id,
    user_id: id,
    username: id,
    total_spend_idr: total,
    stamps_count: 1,
    rank_position: 0,
    gap_to_next_rank_idr: null,
    ...extra,
  };
}
const order = (entries: LeaderboardEntry[]) => computeLeaderboardStanding(entries).ranked.map((e) => e.user_id);

test('the biggest spender leads, however few booths they visited', () => {
  const { ranked, targetEntry, leaderAhead } = computeLeaderboardStanding(
    [entry('explorer', 14_999_999, { stamps_count: 9 }), entry('whale', 15_000_000)],
    'explorer'
  );
  assert.deepEqual(ranked.map((e) => e.user_id), ['whale', 'explorer']);
  assert.equal(leaderAhead?.user_id, 'whale');
  // More stamps win the tie, so drawing level is enough.
  assert.equal(targetEntry?.gap_to_next_rank_idr, 1);
});

test('ties: more stamps, then the first purchase, then the user id', () => {
  assert.deepEqual(
    order([
      entry('d', 100, { first_purchase_ms: 2_000 }),
      entry('c', 100, { first_purchase_ms: 2_000 }),
      entry('b', 100, { first_purchase_ms: 1_000 }),
      entry('a', 100, { first_purchase_ms: 9_000, stamps_count: 2 }),
      entry('0', 99, { stamps_count: 9 }),
    ]),
    ['a', 'b', 'c', 'd', '0']
  );
  // Losing the tie costs one more Rupiah.
  const tied = computeLeaderboardStanding(
    [entry('early', 100, { first_purchase_ms: 1 }), entry('late', 100, { first_purchase_ms: 2 })],
    'late'
  );
  assert.equal(tied.targetEntry?.gap_to_next_rank_idr, 1);
});

test('the server’s own ranking and gap are never worked out again', () => {
  const { ranked, targetEntry } = computeLeaderboardStanding(
    [
      entry('x', 100, { rank_position: 2, gap_to_next_rank_idr: 7 }),
      entry('z', 100, { rank_position: 1 }),
    ],
    'x'
  );
  assert.deepEqual(ranked.map((e) => e.user_id), ['z', 'x']);
  assert.equal(targetEntry?.gap_to_next_rank_idr, 7);
});

test('a live API before migration 018 ranks nobody instead of ranking everybody at Rp 0', () => {
  const ds = loadLocalDataset();
  assert.equal(canRankEvent(ds, EVENT.id, true), true);
  assert.equal(canRankEvent(ds, EVENT.id, false), false);
  const ranked = { ...ds, event_participants: ds.event_participants.map((p) => ({ ...p, total_spend_idr: 0 })) };
  assert.equal(canRankEvent(ranked, EVENT.id, false), true);
});

// ---------------------------------------------------------------------------
// Checkout, void and claim move the total by the exact amount
// ---------------------------------------------------------------------------

test('checkout adds the exact Rupiah paid, with no streak, bonus or cap; a void takes it off', async () => {
  const buyer = passOf(USER_IDS.BUYER_08);
  const before = standingOf(USER_IDS.BUYER_08);
  const start = before.targetEntry!.total_spend_idr;
  assert.equal(start, paidBy(buyer.id));

  const sales = [
    await sell(buyer.qr_code, 15_000_000),
    await sell(buyer.qr_code, 70_000, OTHER_BOOTH),
    await sell(buyer.qr_code, 33_333, TENANT_EVENT_IDS.T03),
  ];
  assert.equal(standingOf(USER_IDS.BUYER_08).targetEntry?.total_spend_idr, start + 15_103_333);
  assert.equal(standingOf(USER_IDS.BUYER_08).targetEntry?.rank_position, 1);
  assert.equal(standingOf(USER_IDS.BUYER_08).targetEntry?.gap_to_next_rank_idr, null);
  for (const sale of sales) assert.equal('points_awarded' in sale, false);

  for (const sale of sales) await voidSale(sale.transaction.id);
  assert.deepEqual(standingOf(USER_IDS.BUYER_08).targetEntry, before.targetEntry);
});

test('a walk-up receipt counts for nobody until it is claimed', async () => {
  const fan = USER_IDS.BUYER_08;
  const start = standingOf(fan).targetEntry!.total_spend_idr;
  const boardTotal = () =>
    standingOf(fan).ranked.reduce((sum, e) => sum + e.total_spend_idr, 0);
  const everybody = boardTotal();

  const { claim_token: token } = await sell(null, 250_000);
  assert.equal(boardTotal(), everybody);
  const claimed = await apiClient.claimOrder(token!, fan);
  assert.equal(claimed.newly_claimed, true);
  assert.equal(standingOf(fan).targetEntry?.total_spend_idr, start + 250_000);
  // Opening the receipt again adds nothing.
  await apiClient.claimOrder(token!, fan);
  assert.equal(boardTotal(), everybody + 250_000);
});

// ---------------------------------------------------------------------------
// One total everywhere: My Pass, the leaderboard and the receipts
// ---------------------------------------------------------------------------

const page = (html: string) => html.replace(/\u00a0/g, ' ');

/** The visitor's Event Hub, rendered by the app itself from what is stored. */
function renderHub(userId: string): string {
  setLocalSessionUserId(userId);
  return page(
    renderToStaticMarkup(
      createElement(
        AppProvider,
        null,
        createElement(
          MemoryRouter,
          { initialEntries: [`/event/${EVENT.id}`] },
          createElement(Routes, null, createElement(Route, { path: '/event/:eventId', element: createElement(EventHubPage) }))
        )
      )
    )
  );
}

function renderLeaderboard(userId: string): string {
  setLocalSessionUserId(userId);
  const Tab = () => {
    const { dataset } = useApp();
    return createElement(EventLeaderboardPanel, {
      event: EVENT,
      dataset,
      currentParticipantId: passOf(userId).id,
    });
  };
  return page(renderToStaticMarkup(createElement(AppProvider, null, createElement(Tab))));
}

const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const cardOf = (html: string, label: string) => {
  const text = textOf(html);
  const start = text.indexOf(label);
  assert.notEqual(start, -1, `${label} is on the page`);
  return text.slice(start, start + 90);
};

function assertSameTotalEverywhere(userId: string): number {
  const ds = loadLocalDataset();
  const pass = passOf(userId, ds);
  const paid = paidBy(pass.id, ds);
  const shown = formatIdr(paid).replace(/\u00a0/g, ' ');
  assert.equal(eventSpendIdr(pass, ds.transactions), paid);

  const hub = renderHub(userId);
  const { targetEntry, leaderAhead, ranked } = standingOf(userId);
  assert.equal(targetEntry?.total_spend_idr, paid);
  assert.ok(cardOf(hub, 'Total Event Spend').includes(`${shown} `), `${shown} on My Pass`);
  assert.match(cardOf(hub, 'Event Rank'), new RegExp(`#${targetEntry!.rank_position} / ${ranked.length}`));
  if (leaderAhead) {
    const gap = formatIdr(targetEntry!.gap_to_next_rank_idr!).replace(/\u00a0/g, ' ');
    assert.ok(cardOf(hub, 'Event Rank').includes(`${gap} to pass #${leaderAhead.rank_position}`));
  }
  assert.ok(renderLeaderboard(userId).includes(shown), `${shown} on the leaderboard`);
  // The receipts listed on My Pass add up to it.
  const receipts = ds.transactions.filter((tx) => tx.participant_id === pass.id && tx.status === 'completed');
  for (const tx of receipts) assert.ok(hub.includes(formatIdr(tx.actual_amount_idr).replace(/\u00a0/g, ' ')));
  return paid;
}

test('every seeded visitor sees one total on My Pass, the leaderboard and the receipts', () => {
  const ds = loadLocalDataset();
  const visitors = ds.event_participants.filter((p) => p.event_id === EVENT.id);
  assert.equal(visitors.length, 15);
  for (const visitor of visitors) {
    const paid = assertSameTotalEverywhere(visitor.user_id);
    const stamped = ds.stamps.some((s) => s.participant_id === visitor.id && s.stamp_type === 'booth');
    assert.equal(paid > 0, stamped, 'booth stamps and a total come together');
  }
});

test('a sale, a void and a claim keep the three in step', async () => {
  const buyer = passOf(USER_IDS.BUYER_08);
  const { transaction } = await sell(buyer.qr_code, 85_000);
  const after = assertSameTotalEverywhere(USER_IDS.BUYER_08);
  await voidSale(transaction.id);
  assert.equal(assertSameTotalEverywhere(USER_IDS.BUYER_08), after - 85_000);
  const { claim_token: token } = await sell(null, 40_000);
  await apiClient.claimOrder(token!, USER_IDS.BUYER_08);
  assert.equal(assertSameTotalEverywhere(USER_IDS.BUYER_08), after - 45_000);
});

// ---------------------------------------------------------------------------
// Browsers that were here before Phase 20
// ---------------------------------------------------------------------------

function reopenWith(dataset: unknown): void {
  flushLocalDataset();
  browser.storage.clear();
  browser.storage.set(OLD_STORE_KEY, JSON.stringify(dataset));
  browser.reopen();
}

test('a stale store with counters at Rp 0 shows the real totals, and keeps the visitor’s own sales', async () => {
  const { transaction } = await sell(passOf(USER_IDS.BUYER_08).qr_code, 123_000);
  const stale = structuredClone(loadLocalDataset());
  for (const p of stale.event_participants) Object.assign(p, { actual_spent_idr: 0, leaderboard_idr: 0 });
  for (const te of stale.tenant_events) Object.assign(te, { event_sales_idr: 0, total_buyers: 0 });
  for (const u of stale.users) u.lifetime_actual_spent_idr = 0;
  reopenWith(stale);

  assert.ok(assertSameTotalEverywhere(USER_IDS.BUYER_08) >= 123_000);
  const ds = loadLocalDataset();
  assert.ok(ds.transactions.some((tx) => tx.id === transaction.id));
  assert.equal(passOf(USER_IDS.BUYER_08, ds).actual_spent_idr, paidBy(passOf(USER_IDS.BUYER_08, ds).id, ds));
  assert.ok(ds.tenant_events.find((te) => te.id === BOOTH)!.event_sales_idr >= 123_000);
  assert.ok(ds.users.find((u) => u.id === USER_IDS.BUYER_08)!.lifetime_actual_spent_idr >= 123_000);

  flushLocalDataset();
  assert.equal(browser.storage.has(OLD_STORE_KEY), false, 'the old key is gone');
  assert.ok(browser.storage.has(DEMO_STORE_KEY));
});

/** What a live server sends one viewer: other people's totals masked, their sales left out. */
function maskedFor(userId: string): DemoSeedDataset {
  const ds = structuredClone(cloneSeedDataset());
  const mine = passOf(userId, ds).id;
  return {
    ...ds,
    event_participants: ds.event_participants.map((p) =>
      p.id === mine ? p : { ...p, actual_spent_idr: 0, leaderboard_idr: 0 }
    ),
    transactions: ds.transactions.filter((tx) => tx.participant_id === mine),
  };
}

test('a store that a dropped connection filled with masked live data is seeded again', () => {
  // The reported bug: 8 stamps and rank #5, but "Total Spent: Rp 0".
  reopenWith(maskedFor(USER_IDS.BUYER_01));
  assert.ok(assertSameTotalEverywhere(USER_IDS.BUYER_05) > 0);
  assert.equal(loadLocalDataset().transactions.length, DEMO_SEED_DATA.transactions.length);
});

test('unreadable, empty and half-written stores start from the seed', () => {
  for (const broken of [{}, [], null, 42, { ...cloneSeedDataset(), transactions: undefined }]) {
    reopenWith(broken);
    assert.equal(loadLocalDataset().event_participants.length, DEMO_SEED_DATA.event_participants.length);
  }
  flushLocalDataset();
  browser.storage.set(DEMO_STORE_KEY, '{"users":[');
  browser.reopen();
  assert.equal(loadLocalDataset().event_participants.length, DEMO_SEED_DATA.event_participants.length);
});

test('live: the server’s total is shown as sent, never the masked counter', () => {
  const { id } = passOf(USER_IDS.BUYER_05);
  // Somebody else's pass: actual_spent_idr is masked to 0 and their sales are left out.
  assert.equal(eventSpendIdr({ id, total_spend_idr: 720_000 }, []), 720_000);
  const [row] = buildLeaderboardEntries(
    {
      event_participants: [{ ...passOf(USER_IDS.BUYER_05), actual_spent_idr: 0, total_spend_idr: 720_000 }],
      stamps: [],
      transactions: [],
    },
    EVENT.id,
    () => 'x'
  );
  assert.equal(row.total_spend_idr, 720_000);
});

// ---------------------------------------------------------------------------
// No points left
// ---------------------------------------------------------------------------

test('My Pass and the leaderboard show Rupiah only', () => {
  const hub = renderHub(USER_IDS.BUYER_05);
  const board = renderLeaderboard(USER_IDS.BUYER_05);
  for (const html of [hub, board]) assert.doesNotMatch(textOf(html), /\bpts\b|\bpoints?\b|streak|1\.25/i);
  assert.match(
    textOf(board),
    /Ranked by confirmed Rupiah spend across all booths\. +Ties go to more booth stamps, then earliest supporter\./
  );
});

test('no source file still writes points, the streak bonus or the scoring controls into the UI', () => {
  const src = path.resolve('src');
  const files = readdirSync(src, { recursive: true })
    .map(String)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.ts$|[\\/]?testing[\\/]/.test(file));
  assert.ok(files.length > 100);
  for (const file of files) {
    const text = readFileSync(path.join(src, file), 'utf8');
    assert.doesNotMatch(
      text,
      /\bpts\b|Leaderboard Points|How Points Work|Streak Bonus|Max Pointable|Advanced scoring|points_awarded|formatPoints/i,
      file
    );
  }
});
