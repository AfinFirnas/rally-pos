// The fanmeet page and the seller's settings, rendered with Demo Mode data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../../db/seed';
import { ApiHttpError, apiClient, loadLocalDataset, saveLocalDataset } from '../../services/apiClient';
import { cloneSeedDataset } from '../../services/api/localStore';
import { FanmeetSettingsPanel } from './components/FanmeetSettingsPanel';
import { MilestoneGoalBar } from './components/MilestoneGoalBar';
import { YourStandingBar } from './components/YourStandingBar';
import { tableQrFilename } from './components/BoothShareQrModal';
import type { FanmeetBoard, FanmeetStanding } from './fanmeetContracts';
import { DEFAULT_SUPPORTER_TIERS } from './fanmeetRules';
import { FanmeetView, type FanmeetViewProps } from './pages/BoothFanmeetPage';

// React's server renderer warns about the router's layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const BOOTH = TENANT_EVENT_IDS.T01;
const brandOf = (boothId: string) => {
  const booth = DEMO_SEED_DATA.tenant_events.find((te) => te.id === boothId)!;
  return DEMO_SEED_DATA.tenants.find((t) => t.id === booth.tenant_id)!;
};
const OWNER = brandOf(BOOTH).owner_user_id;

const html = (element: ReactElement) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, element)).replace(/\u00a0/g, ' ');

function view(board: FanmeetBoard, extra: Partial<FanmeetViewProps> = {}): string {
  return html(
    createElement(FanmeetView, {
      booth: board,
      board,
      scope: board.scope,
      standing: null,
      signInPath: null,
      eventPath: null,
      onScopeChange: () => undefined,
      ...extra,
    })
  );
}

const status = (code: number) => (err: unknown) => err instanceof ApiHttpError && err.status === code;

function manySupporters(count: number): FanmeetBoard {
  return {
    event_id: EVENT,
    event_name: 'Comifuro',
    event_status: 'active',
    booth_id: BOOTH,
    booth_number: 'A-01',
    brand_name: 'Kitsune Ink',
    image_url: null,
    scope: 'event',
    visibility: 'top20',
    board_size: 20,
    supporter_count: count,
    goal: null,
    tiers: [...DEFAULT_SUPPORTER_TIERS],
    supporters: Array.from({ length: Math.min(20, count) }, (_, i) => ({
      rank: i + 1,
      display_name: `Fan${i + 1}`,
      avatar_url: null,
      is_anonymous: false,
      total_spend_idr: 1_000_000 - i * 10_000,
      tier: 'Top Oshi',
    })),
  };
}

test('Demo board: podium, exact Rupiah, tiers, goal and scope switcher', async () => {
  saveLocalDataset(cloneSeedDataset());
  const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, 'event');
  assert.equal(board.visibility, 'top10');
  assert.equal(board.supporters[0].total_spend_idr, 320_000);
  const page = view(board);
  for (const part of [
    'This Event', 'All-Time Hall of Fame', 'Top 10 Supporters', 'Rp 320.000', 'Super Fan',
    'Special Group Pose Session', 'Rp 3.000.000', brandOf(BOOTH).brand_name.replace('&', '&amp;'),
  ]) {
    assert.ok(page.includes(part), part);
  }
  assert.match(page, /aria-label="Top 3 supporters"/);
  // Seen as #2 | #1 | #3, read out in rank order.
  assert.deepEqual([...page.matchAll(/col-start-(\d)/g)].map((m) => m[1]), ['2', '1', '3']);
  // The goal counts every supporter of the board, not only the ones shown.
  const all = (await apiClient.getBoothSupporters(BOOTH, 'event', OWNER)).supporters;
  assert.equal(board.goal?.raised_idr, all.reduce((sum, s) => sum + s.total_spend_idr, 0));
  assert.equal(board.supporter_count, all.length);
});

test('Demo board: custom tier names of the second sample booth', async () => {
  saveLocalDataset(cloneSeedDataset());
  const board = await apiClient.getFanmeetBoard(EVENT, TENANT_EVENT_IDS.T02, 'event');
  assert.equal(board.visibility, 'top20');
  assert.deepEqual(board.tiers.map((t) => t.name), ['Neko Friend', 'Neko Squad', 'Neko Royalty']);
});

test('ranks #4 to #20 are listed under the podium', () => {
  const page = view(manySupporters(35));
  assert.match(page, /35 supporters/);
  for (const name of ['Fan4<', 'Fan20<']) assert.ok(page.includes(name), name);
  assert.ok(!page.includes('Fan21<'));
});

test('a private board leaks nothing, on the page and in the data', async () => {
  saveLocalDataset(cloneSeedDataset());
  await apiClient.updateFanmeetSettings(BOOTH, { supporter_board_visibility: 'private' }, OWNER);
  for (const scope of ['event', 'all_time'] as const) {
    const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, scope);
    assert.deepEqual(
      [board.supporters, board.supporter_count, board.goal, board.tiers, board.board_size],
      [[], null, null, [], 0]
    );
    const mine = await apiClient.getFanmeetStanding(EVENT, BOOTH, scope, USER_IDS.BUYER_02);
    assert.deepEqual([mine.rank, mine.total_spend_idr, mine.gap_to_board_idr], [null, null, null]);
    const page = view(board, { standing: mine, signInPath: '/auth' });
    assert.match(page, /This booth’s supporter ranking is private/);
    assert.doesNotMatch(page, /Rp \d|supporters?<|Your standing|Sign in|Hall of Fame|Pose Session/);
  }
});

test('the public data has only the allowed fields, and masks anonymous supporters', async () => {
  const seed = cloneSeedDataset();
  saveLocalDataset({
    ...seed,
    users: seed.users.map((u) =>
      u.id === USER_IDS.BUYER_02 ? { ...u, anonymous_leaderboard: true, avatar_url: 'https://example.test/x.png' } : u
    ),
  });
  const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, 'event');
  assert.deepEqual([board.supporters[0].display_name, board.supporters[0].avatar_url], ['Anonymous Supporter #1', null]);
  for (const row of board.supporters) {
    assert.deepEqual(Object.keys(row).sort(), [
      'avatar_url', 'display_name', 'is_anonymous', 'rank', 'tier', 'total_spend_idr',
    ]);
  }
  const json = JSON.stringify(board);
  const brand = brandOf(BOOTH);
  const secrets = [
    ...seed.users.flatMap((u) => [u.id, u.email]),
    ...seed.event_participants.map((p) => p.qr_code),
    ...seed.tenant_items.filter((i) => i.tenant_id === brand.id).map((i) => i.item_name),
    seed.users.find((u) => u.id === USER_IDS.BUYER_02)!.username,
  ];
  for (const secret of secrets) assert.ok(!json.includes(secret), secret);
});

test('Your Standing: only for signed-in visitors, with rank, total and gap', async () => {
  saveLocalDataset(cloneSeedDataset());
  const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, 'event');
  const leader = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', USER_IDS.BUYER_02);
  assert.match(view(board, { standing: leader }), /You’re #1 — Leading the board!/);
  assert.match(view(board, { signInPath: '/auth?redirect=x' }), /href="\/auth\?redirect=x"[^>]*>Sign in/);

  const second = board.supporters[1];
  const ds = loadLocalDataset();
  const secondId = ds.users.find((u) => u.username === second.display_name)!.id;
  const chaser = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', secondId);
  assert.equal(chaser.rank, 2);
  assert.ok(chaser.gap_to_next_rank_idr! >= 320_000 - second.total_spend_idr);

  const outsider = await apiClient.getFanmeetStanding(EVENT, BOOTH, 'event', OWNER);
  assert.deepEqual([outsider.rank, outsider.total_spend_idr], [null, 0]);
});

test('YourStandingBar and MilestoneGoalBar on their own', () => {
  const standing: FanmeetStanding = {
    scope: 'event', visibility: 'top10', board_size: 10, rank: 6, total_spend_idr: 155_000,
    tier: 'Super Fan', gap_to_next_rank_idr: 45_000, gap_to_board_idr: 0,
  };
  const bar = html(createElement(YourStandingBar, { standing, tiers: DEFAULT_SUPPORTER_TIERS }));
  for (const part of ['#6', 'Rp 45.000 away from #5', 'Rp 155.000', 'Super Fan']) assert.ok(bar.includes(part), part);
  const ended = html(createElement(YourStandingBar, { standing, tiers: DEFAULT_SUPPORTER_TIERS, ended: true }));
  assert.match(ended, /You finished #6/);
  assert.doesNotMatch(ended, /away from/);
  assert.equal(
    html(createElement(YourStandingBar, { standing: { ...standing, visibility: 'private' }, tiers: [] })),
    ''
  );

  const goal = { label: 'Special Group Pose Session', target_idr: 3_000_000, raised_idr: 1_850_000 };
  const open = html(createElement(MilestoneGoalBar, { goal }));
  assert.match(open, /role="progressbar"[^>]*aria-valuenow="61"/);
  assert.match(open, /Rp 1\.850\.000<\/strong> \/ Rp 3\.000\.000/);
  assert.match(open, /Rp 1\.150\.000 to go/);
  const reached = html(createElement(MilestoneGoalBar, { goal: { ...goal, raised_idr: 9_000_000 } }));
  assert.match(reached, /Goal reached!/);
  assert.match(reached, /width:100%/);
});

test('Seller Fanmeet Settings: saves goal and tiers for the brand, refuses bad ones and strangers', async () => {
  saveLocalDataset(cloneSeedDataset());
  const tiers = [{ name: 'Friend', min_spend_idr: 10_000 }, { name: 'Oshi', min_spend_idr: 300_000 }];
  const saved = await apiClient.updateFanmeetSettings(
    BOOTH,
    { fanmeet_goal: { target_idr: 500_000, label: 'Signed poster' }, supporter_tiers: tiers },
    OWNER
  );
  assert.deepEqual([saved.fanmeet_goal?.label, saved.uses_default_tiers], ['Signed poster', false]);
  assert.equal(saved.supporter_board_visibility, 'top10');
  const board = await apiClient.getFanmeetBoard(EVENT, BOOTH, 'event');
  assert.deepEqual([board.supporters[0].tier, board.goal?.target_idr], ['Oshi', 500_000]);

  const reset = await apiClient.updateFanmeetSettings(BOOTH, { fanmeet_goal: null, supporter_tiers: null }, OWNER);
  assert.deepEqual([reset.fanmeet_goal, reset.uses_default_tiers], [null, true]);

  for (const change of [
    { fanmeet_goal: { target_idr: 0, label: 'x' } },
    { fanmeet_goal: { target_idr: 10, label: ' ' } },
    { supporter_tiers: [...tiers].reverse() },
    { supporter_tiers: [] },
  ]) {
    await assert.rejects(apiClient.updateFanmeetSettings(BOOTH, change, OWNER), status(422));
  }
  await assert.rejects(apiClient.updateFanmeetSettings(BOOTH, { fanmeet_goal: null }, USER_IDS.BUYER_01), status(403));
});

test('Seller Fanmeet Settings panel: summary, goal and tier inputs', () => {
  const settings = {
    supporter_board_visibility: 'top10' as const,
    fanmeet_goal: { target_idr: 3_000_000, label: 'Special Group Pose Session' },
    supporter_tiers: [...DEFAULT_SUPPORTER_TIERS],
    uses_default_tiers: true,
  };
  const render = (defaultOpen: boolean) =>
    html(createElement(FanmeetSettingsPanel, { settings, saving: false, onSave: async () => true, defaultOpen }));
  assert.match(render(false), /Goal Rp 3\.000\.000 (&middot;|·) Default tiers/);
  assert.doesNotMatch(render(false), /<form/);
  const open = render(true);
  assert.match(open, /value="Special Group Pose Session"/);
  assert.equal(open.match(/aria-label="Tier \d name"/g)?.length, 4);
  for (const part of ['Milestone Goal', 'Supporter Tiers', 'Add tier', 'Use defaults', 'Save settings']) {
    assert.ok(open.includes(part), part);
  }
});

test('wrong booth, wrong event and drafts are not found', async () => {
  const seed = cloneSeedDataset();
  saveLocalDataset(seed);
  await assert.rejects(apiClient.getFanmeetBoard(EVENT_IDS.ARCHIVED_CSF, BOOTH, 'event'), status(404));
  await assert.rejects(apiClient.getFanmeetBoard(EVENT, 'nope', 'event'), status(404));
  saveLocalDataset({ ...seed, events: seed.events.map((e) => (e.id === EVENT ? { ...e, status: 'draft' as const } : e)) });
  await assert.rejects(apiClient.getFanmeetBoard(EVENT, BOOTH, 'event'), status(404));
});

test('table QR filename is safe for every booth number', () => {
  assert.equal(tableQrFilename('A-01'), 'fanmeet-qr-a-01.svg');
  assert.equal(tableQrFilename('../B 2'), 'fanmeet-qr-b-2.svg');
  assert.equal(tableQrFilename('ブース'), 'fanmeet-qr-booth.svg');
});
