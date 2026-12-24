// Phase 17a: capped event points and the per-booth Top Supporters boards, in
// Demo Mode (the backend twins are test_phase17a_scoring.py / _supporters_db.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { PointsRules } from '../components/event/HowPointsWork';
import { ScoringFields } from '../features/events/components/ScoringFields';
import {
  maxPointsPerBooth,
  parseScoringDraft,
  scoringDraftFor,
} from '../features/events/scoringDraft';
import {
  SupportersBoard,
  type SupportersBoardProps,
} from '../features/sales/components/BoothSupportersPanel';
import { SupporterPodiumCard } from '../features/sales/components/SupporterPodiumCard';
import {
  buildLeaderboardEntries,
  formatPoints,
  scoreParticipants,
  scoreTransactions,
  scoringRules,
  type ScoredTransaction,
} from '../features/sales/scoring';
import type { BoothSupporter, PublicSupportersResponse } from '../features/sales/supporterContracts';
import { supportersCsv, supportersCsvFilename } from '../features/sales/supporterCsv';
import { computeLeaderboardStanding } from '../features/sales/ledgerEngine';
import { toCsv } from '../lib/csv';
import { ApiHttpError, apiClient, loadLocalDataset, saveLocalDataset } from './apiClient';
import { cloneSeedDataset, loadClientDataset, saveClientDataset } from './api/localStore';
import type { SupporterBoardVisibility } from '../types/types';

const EVENT = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO)!;
const BOOTH = TENANT_EVENT_IDS.T01;
const OWNER = DEMO_SEED_DATA.tenants.find(
  (t) => t.id === DEMO_SEED_DATA.tenant_events.find((te) => te.id === BOOTH)!.tenant_id
)!.owner_user_id;
const RULES = scoringRules({ min_stamp_spend_idr: 20_000 });

const httpError = (status: number, message?: RegExp) => (err: unknown) =>
  err instanceof ApiHttpError && err.status === status && (!message || message.test(err.message));

let txSeq = 0;
function sale(overrides: Partial<ScoredTransaction>): ScoredTransaction {
  txSeq += 1;
  return {
    id: `tx-${String(txSeq).padStart(3, '0')}`,
    participant_id: 'p1',
    tenant_event_id: 'booth-a',
    actual_amount_idr: 40_000,
    multiplier_applied: 1,
    hidden_bounty_bonus_idr: 0,
    status: 'completed',
    created_at: new Date(Date.UTC(2026, 0, 1, 10, txSeq)).toISOString(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

test('three small booths with a streak beat one Rp 15,000,000 purchase', () => {
  const points = scoreParticipants(
    [
      sale({ participant_id: 'whale', actual_amount_idr: 15_000_000 }),
      sale({ participant_id: 'explorer', tenant_event_id: 'booth-a' }),
      sale({ participant_id: 'explorer', tenant_event_id: 'booth-b' }),
      sale({ participant_id: 'explorer', tenant_event_id: 'booth-c', multiplier_applied: 1.25 }),
    ],
    RULES
  );
  assert.equal(points.get('whale'), 150);
  assert.equal(points.get('explorer'), 390);
});

test('the cap is cumulative per booth, the stamp is once, and null removes the cap', () => {
  const visits = [
    sale({ actual_amount_idr: 80_000 }),
    sale({ actual_amount_idr: 80_000 }),
    sale({ actual_amount_idr: 80_000 }),
  ];
  const perTx = scoreTransactions(visits, RULES);
  assert.deepEqual(visits.map((tx) => perTx.get(tx.id)), [140, 10, 0]);
  const uncapped = scoringRules({ min_stamp_spend_idr: 20_000, max_pointable_spend_per_booth: null });
  assert.equal(scoreParticipants(visits, uncapped).get('p1'), 100 + 120);
});

test('voided sales and unclaimed walk-ups score nothing; a void hands the stamp to the next sale', () => {
  const first = sale({});
  const second = sale({});
  assert.equal(scoreTransactions([first, second], RULES).get(second.id), 20);
  const afterVoid = scoreTransactions([{ ...first, status: 'voided' }, second], RULES);
  assert.equal(afterVoid.has(first.id), false);
  assert.equal(afterVoid.get(second.id), 120);
  assert.equal(scoreTransactions([sale({ participant_id: null })], RULES).size, 0);
});

test('events without the new columns score with the defaults', () => {
  assert.deepEqual(scoringRules({ min_stamp_spend_idr: 25_000 }), {
    minStampSpendIdr: 25_000,
    stampBonusPoints: 100,
    spendPointStep: 2_000,
    maxPointableSpendPerBooth: 100_000,
  });
  assert.equal(formatPoints(1250), '1.250 pts');
});

test('Demo Mode: checkout awards points, and a void takes them off both boards', async () => {
  saveLocalDataset(cloneSeedDataset());
  const buyer = loadLocalDataset().event_participants.find(
    (p) => p.event_id === EVENT.id && p.user_id === USER_IDS.BUYER_08
  )!;
  const pointsOf = (participantId: string) =>
    buildLeaderboardEntries(loadLocalDataset(), EVENT.id, () => 'x').find(
      (e) => e.participant_id === participantId
    )!.points;
  const supporterOf = async (userId: string) =>
    (await apiClient.getBoothSupporters(BOOTH, 'event', OWNER)).supporters.find(
      (s) => s.user_id === userId
    );

  const before = pointsOf(buyer.id);
  assert.equal(await supporterOf(USER_IDS.BUYER_08), undefined);

  const res = await apiClient.processPosCheckout(
    {
      client_tx_id: 'phase17a-checkout',
      event_id: EVENT.id,
      tenant_event_id: BOOTH,
      buyer_qr_code: buyer.qr_code,
      actual_amount_idr: 15_000_000,
      items: null,
    },
    OWNER
  );
  assert.ok(res.points_awarded! >= 150);
  assert.equal(pointsOf(buyer.id) - before, res.points_awarded);
  const top = (await supporterOf(USER_IDS.BUYER_08))!;
  assert.equal(top.rank, 1);
  assert.equal(top.total_spend_idr, 15_000_000);

  await apiClient.reversePosTransaction(
    { transaction_id: res.transaction.id, admin_void_pin: EVENT.admin_void_pin },
    OWNER
  );
  assert.equal(pointsOf(buyer.id), before);
  assert.equal(await supporterOf(USER_IDS.BUYER_08), undefined);
});

test('leaderboard ranks and gaps use points, not Rupiah', () => {
  const entry = (id: string, points: number, leaderboard_idr: number) => ({
    participant_id: id,
    event_id: 'e',
    user_id: id,
    username: id,
    points,
    leaderboard_idr,
    streak_expires_at: null,
    stamps_count: 1,
    rank_position: 0,
  });
  const standing = computeLeaderboardStanding(
    [entry('whale', 150, 15_000_000), entry('explorer', 390, 130_000)],
    'whale'
  );
  assert.equal(standing.targetEntry?.rank_position, 2);
  assert.ok(standing.gapToOvertakePoints >= 240);

  // Same points and stamps: the first buyer leads; without sales, the user id decides.
  const tied = [
    { ...entry('b', 100, 0), first_purchase_ms: 2_000 },
    { ...entry('c', 100, 0), first_purchase_ms: 1_000 },
    entry('d', 100, 0),
    { ...entry('a', 100, 0), first_purchase_ms: 2_000 },
  ];
  assert.deepEqual(computeLeaderboardStanding(tied).top10.map((e) => e.user_id), ['c', 'a', 'b', 'd']);
  // The server's own ranking is never re-sorted.
  const ranked = [{ ...entry('x', 100, 0), rank_position: 2 }, { ...entry('z', 100, 0), rank_position: 1 }];
  assert.deepEqual(computeLeaderboardStanding(ranked).top10.map((e) => e.user_id), ['z', 'x']);
});

// ---------------------------------------------------------------------------
// Organizer scoring form + "How Points Work"
// ---------------------------------------------------------------------------

test('scoring draft: defaults, no cap, and limits', () => {
  const draft = scoringDraftFor();
  assert.deepEqual(parseScoringDraft(draft), {
    stamp_bonus_points: 100,
    spend_point_step: 2_000,
    max_pointable_spend_per_booth: 100_000,
  });
  assert.equal(maxPointsPerBooth(draft), 150);
  assert.equal(parseScoringDraft({ ...draft, noCap: true }).max_pointable_spend_per_booth, null);
  assert.equal(maxPointsPerBooth({ ...draft, noCap: true }), null);
  assert.equal(parseScoringDraft({ ...draft, cap: 'Rp 250.000' }).max_pointable_spend_per_booth, 250_000);
  assert.throws(() => parseScoringDraft({ ...draft, spendStep: '0' }), /between Rp/);
  assert.throws(() => parseScoringDraft({ ...draft, cap: '2000000000' }), /No cap/);
  assert.throws(() => parseScoringDraft({ ...draft, stampBonus: '2000000' }), /1\.000\.000/);
  assert.equal(scoringDraftFor({ ...EVENT, max_pointable_spend_per_booth: null }).noCap, true);
});

test('organizer form shows the cap field with its reason; advanced fields start closed', () => {
  const html = renderToStaticMarkup(
    createElement(ScoringFields, { draft: scoringDraftFor(), onChange: () => undefined })
  );
  assert.match(html, /Max Pointable Spend \/ Booth \(Rp\)/);
  assert.match(html, /single expensive purchase can’t win the event/);
  assert.match(html, /Max 150 pts per booth/);
  assert.match(html, /Advanced scoring/);
  assert.doesNotMatch(html, /Stamp Bonus/);
});

test('How Points Work explains stamps, the cap and the streak with the event’s own numbers', () => {
  const html = renderToStaticMarkup(createElement(PointsRules, { event: EVENT })).replace(/\u00a0/g, ' ');
  assert.match(html, /New booth stamp: \+100 pts/);
  assert.match(html, /Rp 20\.000 or more/);
  assert.match(html, /first Rp 100\.000 at each booth counts \(up to \+50 pts\)/);
  assert.match(html, /1\.25x/);
  assert.match(html, /3 different booths within 60 minutes/);
  const uncapped = renderToStaticMarkup(
    createElement(PointsRules, { event: { ...EVENT, max_pointable_spend_per_booth: null } })
  );
  assert.match(uncapped, /Everything you spend at a booth counts/);
});

test('Demo Mode: editing an event’s scoring re-ranks past sales', async () => {
  saveLocalDataset(cloneSeedDataset());
  const total = () =>
    buildLeaderboardEntries(loadLocalDataset(), EVENT.id, () => 'x').reduce((sum, e) => sum + e.points, 0);
  const before = total();
  const { event } = await apiClient.updateEventScoring(EVENT.id, {
    stamp_bonus_points: 0,
    spend_point_step: 2_000,
    max_pointable_spend_per_booth: null,
  });
  assert.equal(event.max_pointable_spend_per_booth, null);
  assert.equal(event.name, EVENT.name);
  assert.notEqual(total(), before);
});

// ---------------------------------------------------------------------------
// Top Supporters (Demo Mode)
// ---------------------------------------------------------------------------

test('This Event and All-Time rank by plain Rupiah across the brand’s booths', async () => {
  saveLocalDataset(cloneSeedDataset());
  const event = await apiClient.getBoothSupporters(BOOTH, 'event', OWNER);
  const allTime = await apiClient.getBoothSupporters(BOOTH, 'all_time', OWNER);
  assert.equal(event.visibility, 'top10');
  assert.equal(event.supporters[0].user_id, USER_IDS.BUYER_02);
  assert.equal(event.supporters[0].total_spend_idr, 320_000);
  // Rizky also bought at last year's booth: 250k + 225k takes the All-Time lead.
  assert.equal(allTime.supporters[0].user_id, USER_IDS.BUYER_01);
  assert.equal(allTime.supporters[0].total_spend_idr, 475_000);
  for (const board of [event, allTime]) {
    const totals = board.supporters.map((s) => s.total_spend_idr);
    assert.deepEqual(totals, [...totals].sort((a, b) => b - a));
    assert.deepEqual(board.supporters.map((s) => s.rank), totals.map((_, i) => i + 1));
  }
});

test('perks toggle per board, keep their note and survive a UI save', async () => {
  saveLocalDataset(cloneSeedDataset());
  const claimed = await apiClient.updateSupporterPerk(
    BOOTH, USER_IDS.BUYER_02, 'event', { perk_claimed: true, perk_note: '  Signed   cheki ' }, OWNER
  );
  assert.equal(claimed.perk_note, 'Signed cheki');
  assert.ok(claimed.claimed_at);
  saveClientDataset(loadClientDataset());

  const find = async (scope: 'event' | 'all_time') =>
    (await apiClient.getBoothSupporters(BOOTH, scope, OWNER)).supporters.find(
      (s) => s.user_id === USER_IDS.BUYER_02
    )!;
  assert.equal((await find('event')).perk_claimed, true);
  assert.equal((await find('all_time')).perk_claimed, false);

  const undone = await apiClient.updateSupporterPerk(BOOTH, USER_IDS.BUYER_02, 'event', { perk_claimed: false }, OWNER);
  assert.equal(undone.claimed_at, null);
  assert.equal(undone.perk_note, 'Signed cheki');
  await assert.rejects(
    apiClient.updateSupporterPerk(BOOTH, OWNER, 'event', { perk_claimed: true }, OWNER),
    httpError(404, /not on this supporter board/)
  );
});

test('visibility: private hides everything, top3 / top10 / top20 show only the top N', async () => {
  saveLocalDataset(cloneSeedDataset());
  const visitor = USER_IDS.BUYER_02;
  const show = (visibility: SupporterBoardVisibility) =>
    apiClient.updateFanmeetSettings(BOOTH, { supporter_board_visibility: visibility }, OWNER);
  const all = (await apiClient.getBoothSupporters(BOOTH, 'event', OWNER)).supporters.length;
  assert.ok(all > 3);

  await show('top3');
  const shown = await apiClient.getPublicSupporters(BOOTH, visitor);
  assert.equal(shown.supporters.length, 3);
  assert.deepEqual(shown.supporters.map((s) => s.is_current_user), [true, false, false]);
  for (const [visibility, size] of [['top10', 10], ['top20', 20]] as const) {
    await show(visibility);
    assert.equal((await apiClient.getPublicSupporters(BOOTH, visitor)).supporters.length, Math.min(size, all));
  }

  await show('private');
  assert.deepEqual(await apiClient.getPublicSupporters(BOOTH, visitor), {
    visibility: 'private',
    supporters: [],
  });
});

test('only the seller manages the board; visitors without a pass may read the public one', async () => {
  saveLocalDataset(cloneSeedDataset());
  await assert.rejects(apiClient.getBoothSupporters(BOOTH, 'event', USER_IDS.BUYER_02), httpError(403));
  await assert.rejects(
    apiClient.updateFanmeetSettings(BOOTH, { supporter_board_visibility: 'top20' }, USER_IDS.BUYER_02),
    httpError(403)
  );
  const ds = loadLocalDataset();
  saveLocalDataset({
    ...ds,
    event_participants: ds.event_participants.filter((p) => p.user_id !== USER_IDS.BUYER_03),
  });
  const board = await apiClient.getPublicSupporters(BOOTH, USER_IDS.BUYER_03);
  assert.equal(board.visibility, 'top10');
  assert.ok(board.supporters.length > 0);
});

test('anonymous visitors are masked on both boards; the public one carries no private fields', async () => {
  const seed = cloneSeedDataset();
  saveLocalDataset({
    ...seed,
    users: seed.users.map((u) =>
      u.id === USER_IDS.BUYER_02
        ? { ...u, anonymous_leaderboard: true, avatar_url: 'https://example.test/sora.png' }
        : u
    ),
  });
  const seller = (await apiClient.getBoothSupporters(BOOTH, 'event', OWNER)).supporters[0];
  assert.deepEqual(
    [seller.display_name, seller.avatar_url, seller.is_anonymous],
    ['Anonymous Supporter #1', null, true]
  );
  const board = await apiClient.getPublicSupporters(BOOTH, USER_IDS.BUYER_01);
  assert.equal(board.supporters[0].display_name, 'Anonymous Supporter #1');
  for (const row of board.supporters) {
    assert.deepEqual(
      Object.keys(row).sort(),
      ['avatar_url', 'display_name', 'is_current_user', 'rank', 'total_spend_idr']
    );
  }
  assert.doesNotMatch(JSON.stringify(board), /SoraAoi|sora\.aoi|item|menu/i);
});

test('older demo stores gain the sample board without losing the seller’s own choice', () => {
  const store = new Map<string, string>();
  const globals = globalThis as unknown as { window?: unknown };
  globals.window = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  };
  try {
    const { booth_supporter_perks: _perks, ...old } = cloneSeedDataset();
    const save = (visibility?: 'private') =>
      store.set(
        'rallypos_demo_dataset_v1',
        JSON.stringify({
          ...old,
          tenants: old.tenants.map((t) => ({ ...t, supporter_board_visibility: visibility })),
        })
      );
    const kitsune = () => loadLocalDataset().tenants.find((t) => t.owner_user_id === OWNER)!;
    save();
    assert.equal(kitsune().supporter_board_visibility, 'top10');
    assert.equal(kitsune().fanmeet_goal_target_idr, 3_000_000);
    assert.equal(loadLocalDataset().booth_supporter_perks.length, 2);
    save('private');
    assert.equal(kitsune().supporter_board_visibility, 'private');
  } finally {
    delete globals.window;
  }
});

// ---------------------------------------------------------------------------
// Seller tab, CSV and visitor podium
// ---------------------------------------------------------------------------

function supporter(rank: number, overrides: Partial<BoothSupporter> = {}): BoothSupporter {
  return {
    rank,
    user_id: `user-${rank}`,
    display_name: `Fan${rank}`,
    avatar_url: null,
    is_anonymous: false,
    total_spend_idr: 100_000 - rank * 1_000,
    transaction_count: rank,
    items_count: rank + 1,
    last_visit_at: '2026-05-17T11:00:00.000Z',
    perk_claimed: false,
    perk_note: null,
    tier: null,
    ...overrides,
  };
}

function renderBoard(overrides: Partial<SupportersBoardProps> = {}): string {
  return renderToStaticMarkup(
    createElement(SupportersBoard, {
      brandName: 'Kitsune Ink Studio',
      scope: 'event',
      visibility: 'private',
      settings: null,
      supporters: [supporter(1, { perk_claimed: true, perk_note: 'Signed cheki' }), supporter(2), supporter(3), supporter(4)],
      error: null,
      savingSettings: false,
      savingUserId: null,
      onScopeChange: () => undefined,
      onSettingsChange: async () => true,
      onPerkChange: async () => true,
      onShare: () => undefined,
      onExport: () => undefined,
      ...overrides,
    })
  ).replace(/\u00a0/g, ' ');
}

test('Seller tab: scope toggle, visibility selector, podium accents, perks and export', () => {
  const html = renderBoard();
  for (const label of ['Top Supporters', 'This Event', 'All-Time', 'Private (Only Me)', 'Public Top 3', 'Public Top 10', 'Public Top 20', 'Share / Table QR', 'Export CSV', 'Signed cheki']) {
    assert.ok(html.includes(label), label);
  }
  assert.match(html, /Rp 99\.000/);
  assert.match(html, /1 order &middot;|1 order ·/);
  assert.match(html, /tint-gold/);
  assert.match(html, /tint-silver/);
  assert.match(html, /tint-bronze/);
  assert.equal(html.match(/role="checkbox"/g)?.length, 4);
  assert.equal(html.match(/aria-checked="true"/g)?.length, 1);
});

test('Seller tab: the selector marks the active visibility and says who can see the board', () => {
  const pressed = (html: string) =>
    [...html.matchAll(/aria-pressed="true"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(pressed(renderBoard()), ['This Event', 'Private (Only Me)']);
  assert.match(renderBoard(), /Only you see this board/);
  const top10 = renderBoard({ visibility: 'top10', scope: 'all_time' });
  assert.deepEqual(pressed(top10), ['All-Time', 'Public Top 10']);
  assert.match(top10, /Your menu stays hidden/);
});

test('Seller tab: loading, empty and error states', () => {
  assert.match(renderBoard({ supporters: null }), /Loading supporters/);
  assert.match(renderBoard({ supporters: [] }), /No supporters yet/);
  assert.match(renderBoard({ supporters: null, error: 'Offline' }), /role="alert"[^>]*>Offline/);
});

test('supporters CSV: quoting, formula guard, and no user ids', () => {
  const csv = supportersCsv([
    supporter(1, { display_name: 'Aya, "the" Fan', perk_claimed: true, perk_note: '=HYPERLINK("x")' }),
    supporter(2, { display_name: 'Anonymous Supporter #2', is_anonymous: true }),
  ]);
  const [header, first, second] = csv.split('\n');
  assert.equal(header, 'rank,supporter,total_spend_idr,transactions,items,last_visit_at,perk_claimed,perk_note');
  assert.equal(
    first,
    `1,"Aya, ""the"" Fan",99000,1,2,2026-05-17T11:00:00.000Z,yes,"'=HYPERLINK(""x"")"`
  );
  assert.equal(second, '2,Anonymous Supporter #2,98000,2,3,2026-05-17T11:00:00.000Z,no,');
  assert.doesNotMatch(csv, /user-/);
  assert.equal(
    supportersCsvFilename('A-01', 'all_time', new Date('2026-05-17T00:00:00Z')),
    'top-supporters-a-01-all-time-2026-05-17.csv'
  );
  // Numbers are never mangled by the guard; negative ones included.
  assert.equal(toCsv(['a'], [[-5], ['-5'], [null]]), "a\n-5\n'-5\n");
});

test('Visitor podium: nothing when private; otherwise names and totals with "You" marked', () => {
  const render = (board: PublicSupportersResponse) =>
    renderToStaticMarkup(createElement(SupporterPodiumCard, { board })).replace(/\u00a0/g, ' ');
  const rows = [
    { rank: 1, display_name: 'Anonymous Supporter #1', avatar_url: null, total_spend_idr: 320_000, is_current_user: false },
    { rank: 2, display_name: 'YukiTanaka', avatar_url: null, total_spend_idr: 300_000, is_current_user: true },
  ];
  assert.equal(render({ visibility: 'private', supporters: rows }), '');
  const html = render({ visibility: 'top3', supporters: rows });
  assert.match(html, /Top Supporters/);
  assert.match(html, /Rp 320\.000/);
  assert.equal(html.match(/aria-current="true"/g)?.length, 1);
  assert.equal(html.match(/You</g)?.length, 1);
  const menu = DEMO_SEED_DATA.tenant_items.filter((i) => i.tenant_id === DEMO_SEED_DATA.tenants[0].id);
  for (const item of menu) assert.ok(!html.includes(item.item_name));
  assert.match(render({ visibility: 'top10', supporters: [] }), /No supporters yet/);
});
