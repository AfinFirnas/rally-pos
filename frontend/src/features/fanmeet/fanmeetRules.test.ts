// Fanmeet board rules: ties, gaps, tiers, names and copy. The backend twin is
// backend/tests/test_phase19_fanmeet_rules.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareStandings,
  DEFAULT_SUPPORTER_TIERS,
  formatRupiah,
  goalProgress,
  isAhead,
  MAX_RUPIAH_SETTING,
  publicIdentity,
  resolveTier,
  rupiahToEnterBoard,
  rupiahToOvertake,
  standingMessage,
  supporterTiers,
  supporterTiersError,
  tierLevel,
  type BoardStanding,
} from './fanmeetRules';
import { fanmeetPath, fanmeetUrl, type FanmeetSettings, type FanmeetStanding } from './fanmeetContracts';
import { fanmeetDraftFor, parseFanmeetDraft } from './fanmeetSettingsDraft';

const row = (userId: string, totalIdr: number, firstPurchaseMs: number | null = 1_000): BoardStanding => ({
  userId,
  totalIdr,
  firstPurchaseMs,
});
const NEWCOMER = row('n', 0, null);
const text = (value: string) => value.replace(/\u00a0/g, ' ');

test('order: total first, then the earlier first purchase, then the lower user id', () => {
  const rows = [row('d', 50, 1), row('c', 100, 20), row('b', 100, 10), row('a', 100, 20)];
  assert.deepEqual([...rows].sort(compareStandings).map((r) => r.userId), ['b', 'a', 'c', 'd']);
  assert.equal(compareStandings(rows[0], rows[0]), 0);
});

test('gap to overtake: a tie is enough only for the earlier buyer', () => {
  assert.equal(rupiahToOvertake(row('late', 100, 20), row('early', 145, 10)), 46);
  assert.equal(rupiahToOvertake(row('early', 100, 10), row('late', 145, 20)), 45);
  assert.equal(rupiahToOvertake(row('late', 145, 20), row('early', 145, 10)), 1);
  assert.equal(rupiahToOvertake(row('a', 200), row('b', 100)), 0);
  // Paying exactly the gap always puts you ahead; one Rupiah less never does.
  for (const [mine, ahead] of [[row('late', 100, 20), row('early', 145, 10)], [row('early', 100, 10), row('late', 145, 20)]]) {
    const gap = rupiahToOvertake(mine, ahead);
    assert.equal(isAhead({ ...mine, totalIdr: mine.totalIdr + gap }, ahead), true);
    assert.equal(isAhead({ ...mine, totalIdr: mine.totalIdr + gap - 1 }, ahead), false);
  }
});

test('gap to the public board: free places need any purchase, a full board its last total + 1', () => {
  assert.equal(rupiahToEnterBoard(NEWCOMER, null), 1);
  assert.equal(rupiahToEnterBoard(row('a', 10), null), 0);
  assert.equal(rupiahToEnterBoard(NEWCOMER, row('last', 80_000)), 80_001);
});

test('tiers: defaults, thresholds, custom tiers and badge strength', () => {
  const nameAt = (total: number) => resolveTier(total, DEFAULT_SUPPORTER_TIERS)?.name ?? null;
  assert.deepEqual(
    [49_999, 50_000, 149_999, 150_000, 350_000, 749_999, 750_000].map(nameAt),
    [null, 'Fan', 'Fan', 'Super Fan', 'VIP', 'VIP', 'Top Oshi']
  );
  const custom = [{ name: 'Neko Friend', min_spend_idr: 10 }, { name: 'Neko Royalty', min_spend_idr: 20 }];
  assert.equal(resolveTier(15, supporterTiers(custom))?.name, 'Neko Friend');
  assert.equal(supporterTiers(null), DEFAULT_SUPPORTER_TIERS);
  assert.equal(supporterTiers([{ name: 'x', min_spend_idr: 0 }]), DEFAULT_SUPPORTER_TIERS);
  assert.deepEqual(DEFAULT_SUPPORTER_TIERS.map((t) => tierLevel(t.name, DEFAULT_SUPPORTER_TIERS)), [0, 1, 2, 3]);
  assert.deepEqual(custom.map((t) => tierLevel(t.name, custom)), [0, 3]);
});

test('tier validation: 1 to 5 tiers, strictly ascending positive integers, distinct short names', () => {
  const tier = (name: string, min_spend_idr: number) => ({ name, min_spend_idr });
  assert.equal(supporterTiersError(DEFAULT_SUPPORTER_TIERS), null);
  const bad = [
    [],
    [1, 2, 3, 4, 5, 6].map((n) => tier(`T${n}`, n)),
    [tier('A', 10), tier('B', 10)],
    [tier('A', 20), tier('B', 10)],
    [tier('A', 0)],
    [tier('A', -5)],
    [tier('A', 1.5)],
    [tier('A', Number.NaN)],
    [tier('A', MAX_RUPIAH_SETTING + 1)],
    [tier('  ', 10)],
    [tier('x'.repeat(25), 10)],
    [tier('Fan', 10), tier(' fan ', 20)],
  ];
  for (const tiers of bad) assert.ok(supporterTiersError(tiers), JSON.stringify(tiers));
});

test('names: anonymous supporters keep only their rank', () => {
  const user = { username: 'Sora', avatar_url: 'https://example.test/a.png' };
  assert.deepEqual(publicIdentity(4, { ...user, anonymous_leaderboard: true }), {
    display_name: 'Anonymous Supporter #4',
    avatar_url: null,
    is_anonymous: true,
  });
  assert.equal(publicIdentity(4, user).display_name, 'Sora');
});

test('milestone goal: rounds down, so 100% means reached', () => {
  assert.deepEqual(goalProgress(1_850_000, 3_000_000), { percent: 61, reached: false, remainingIdr: 1_150_000 });
  assert.equal(goalProgress(2_999_999, 3_000_000).percent, 99);
  assert.deepEqual(goalProgress(4_000_000, 3_000_000), { percent: 100, reached: true, remainingIdr: 0 });
  assert.equal(text(formatRupiah(1_850_000)), 'Rp 1.850.000');
});

function standing(overrides: Partial<FanmeetStanding> = {}): FanmeetStanding {
  return {
    scope: 'event',
    visibility: 'top10',
    board_size: 10,
    rank: 6,
    total_spend_idr: 100_000,
    tier: 'Fan',
    gap_to_next_rank_idr: 45_000,
    gap_to_board_idr: 0,
    ...overrides,
  };
}

test('Your Standing copy: ranked, leading, outside the board, unranked, private and ended', () => {
  const say = (s: Partial<FanmeetStanding>, ended = false) => {
    const message = standingMessage(standing(s), ended);
    return message && [message.headline, message.detail].map((line) => line && text(line));
  };
  assert.deepEqual(say({}), ['You’re #6 — Rp 45.000 away from #5', null]);
  assert.deepEqual(say({ rank: 1, gap_to_next_rank_idr: null }), ['You’re #1 — Leading the board!', null]);
  assert.deepEqual(say({ rank: 14, gap_to_next_rank_idr: 500, gap_to_board_idr: 30_000 }), [
    'You’re #14 — Rp 500 away from #13',
    'Rp 30.000 away from entering Top 10',
  ]);
  const unranked = { rank: null, total_spend_idr: 0, tier: null, gap_to_next_rank_idr: null };
  assert.deepEqual(say({ ...unranked, gap_to_board_idr: 80_001 }), ['Rp 80.001 away from entering Top 10', null]);
  assert.deepEqual(say({ ...unranked, gap_to_board_idr: 1 }), ['Any purchase here puts you in the Top 10', null]);
  assert.equal(say({ visibility: 'private', rank: null }), null);
  assert.deepEqual(say({}, true), ['You finished #6', null]);
  assert.equal(say(unranked, true), null);
});

test('Fanmeet Settings form: round trip, removals and clear errors', () => {
  const settings: FanmeetSettings = {
    supporter_board_visibility: 'top10',
    fanmeet_goal: { target_idr: 3_000_000, label: 'Special Group Pose Session' },
    supporter_tiers: [...DEFAULT_SUPPORTER_TIERS],
    uses_default_tiers: true,
  };
  const draft = fanmeetDraftFor(settings);
  assert.deepEqual(parseFanmeetDraft(draft), { fanmeet_goal: settings.fanmeet_goal, supporter_tiers: null });
  assert.equal(parseFanmeetDraft({ ...draft, goalTargetIdr: null, goalLabel: ' ' }).fanmeet_goal, null);
  assert.throws(() => parseFanmeetDraft({ ...draft, goalLabel: '' }), /what the milestone goal unlocks/);
  assert.throws(() => parseFanmeetDraft({ ...draft, goalTargetIdr: null }), /Rupiah target/);
  assert.throws(
    () => parseFanmeetDraft({ ...draft, tiers: [{ name: 'A', minSpendIdr: 20 }, { name: 'B', minSpendIdr: 10 }] }),
    /more Rupiah than the one before/
  );
  assert.throws(() => parseFanmeetDraft({ ...draft, tiers: [{ name: 'A', minSpendIdr: null }] }), /above Rp 0/);
  assert.deepEqual(parseFanmeetDraft({ ...draft, tiers: [{ name: ' Oshi ', minSpendIdr: 10 }] }).supporter_tiers, [
    { name: 'Oshi', min_spend_idr: 10 },
  ]);
});

test('share link: ids are encoded, the origin is the page’s own', () => {
  assert.equal(fanmeetPath('e/1', 'b?2'), '/events/e%2F1/booths/b%3F2/fanmeet');
  assert.equal(fanmeetUrl('e', 'b', 'https://pos.example'), 'https://pos.example/events/e/booths/b/fanmeet');
});
