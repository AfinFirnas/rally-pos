/**
 * Event leaderboard points: mirror of backend/app/sales/scoring.py (Phase 17a).
 *
 * A visitor scores per booth:
 *   stamp points   once, on their first purchase there that meets the stamp minimum
 *   spend points   +1 per `spend_point_step` Rupiah, counting at most
 *                  `max_pointable_spend_per_booth` across all their purchases there
 * Both are multiplied by the sale's `multiplier_applied`; a Hidden Bounty bonus
 * adds its Rupiah value at the same step, outside the cap and the multiplier.
 *
 * Points are always computed from the sales, never stored, so voids and edited
 * event rules show up at once.
 */
import type { Event, EventParticipant, LeaderboardEntry, Stamp, Transaction } from '../../types/types';

export const DEFAULT_MIN_STAMP_SPEND_IDR = 20_000;
export const DEFAULT_STAMP_BONUS_POINTS = 100;
export const DEFAULT_SPEND_POINT_STEP = 2_000;
export const DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH = 100_000;

export interface ScoringRules {
  minStampSpendIdr: number;
  stampBonusPoints: number;
  spendPointStep: number;
  /** null = no cap. */
  maxPointableSpendPerBooth: number | null;
}

type ScoringEvent = Pick<
  Event,
  'min_stamp_spend_idr' | 'stamp_bonus_points' | 'spend_point_step' | 'max_pointable_spend_per_booth'
>;

export type ScoredTransaction = Pick<
  Transaction,
  | 'id'
  | 'participant_id'
  | 'tenant_event_id'
  | 'actual_amount_idr'
  | 'multiplier_applied'
  | 'hidden_bounty_bonus_idr'
  | 'status'
  | 'created_at'
>;

/** Missing fields (API before migration 014) mean the defaults; a null cap means no cap. */
export function scoringRules(event: ScoringEvent): ScoringRules {
  const cap = event.max_pointable_spend_per_booth;
  return {
    minStampSpendIdr: event.min_stamp_spend_idr ?? DEFAULT_MIN_STAMP_SPEND_IDR,
    stampBonusPoints: event.stamp_bonus_points ?? DEFAULT_STAMP_BONUS_POINTS,
    spendPointStep: event.spend_point_step ?? DEFAULT_SPEND_POINT_STEP,
    maxPointableSpendPerBooth: cap === undefined ? DEFAULT_MAX_POINTABLE_SPEND_PER_BOOTH : cap,
  };
}

/** points x multiplier, rounded half up in whole hundredths (no float drift). */
function boosted(points: number, multiplier: number): number {
  return Math.floor((points * Math.round(multiplier * 100) + 50) / 100);
}

/** One visitor's completed sales at one booth. */
function scoreBoothVisits(
  visits: ScoredTransaction[],
  rules: ScoringRules,
  points: Map<string, number>
): void {
  const { spendPointStep: step, maxPointableSpendPerBooth: cap } = rules;
  const spendPoints = (totalIdr: number) =>
    Math.floor((cap === null ? totalIdr : Math.min(totalIdr, cap)) / step);
  const inOrder = [...visits].sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id < b.id ? -1 : 1)
  );

  let spent = 0;
  let stamped = false;
  for (const tx of inOrder) {
    let base = spendPoints(spent + tx.actual_amount_idr) - spendPoints(spent);
    spent += tx.actual_amount_idr;
    if (!stamped && tx.actual_amount_idr >= rules.minStampSpendIdr) {
      stamped = true;
      base += rules.stampBonusPoints;
    }
    const bounty = Math.floor((tx.hidden_bounty_bonus_idr || 0) / step);
    points.set(tx.id, boosted(base, tx.multiplier_applied) + bounty);
  }
}

/** Points per transaction id. Voided sales and unclaimed walk-ups score nothing. */
export function scoreTransactions(
  transactions: readonly ScoredTransaction[],
  rules: ScoringRules
): Map<string, number> {
  const visits = new Map<string, ScoredTransaction[]>();
  for (const tx of transactions) {
    if (tx.status !== 'completed' || tx.participant_id === null) continue;
    const key = `${tx.participant_id}|${tx.tenant_event_id}`;
    const rows = visits.get(key);
    if (rows) rows.push(tx);
    else visits.set(key, [tx]);
  }
  const points = new Map<string, number>();
  for (const rows of visits.values()) scoreBoothVisits(rows, rules, points);
  return points;
}

/** Total points per participant id. */
export function scoreParticipants(
  transactions: readonly ScoredTransaction[],
  rules: ScoringRules
): Map<string, number> {
  const byTransaction = scoreTransactions(transactions, rules);
  const totals = new Map<string, number>();
  for (const tx of transactions) {
    const points = byTransaction.get(tx.id);
    if (points === undefined || tx.participant_id === null) continue;
    totals.set(tx.participant_id, (totals.get(tx.participant_id) ?? 0) + points);
  }
  return totals;
}

/**
 * A visitor's points: the server's total when it sent one (it sees every sale),
 * otherwise computed from the sales at hand (Demo Mode, or the visitor's own).
 */
export function participantPoints(
  participant: EventParticipant,
  event: ScoringEvent | undefined,
  transactions: readonly Transaction[]
): number {
  if (typeof participant.leaderboard_points === 'number') return participant.leaderboard_points;
  if (!event) return 0;
  const own = transactions.filter((tx) => tx.participant_id === participant.id);
  return scoreParticipants(own, scoringRules(event)).get(participant.id) ?? 0;
}

interface LeaderboardSource {
  events: readonly Event[];
  event_participants: readonly EventParticipant[];
  stamps: readonly Stamp[];
  transactions: readonly Transaction[];
}

/** Unranked leaderboard rows of one event, for computeLeaderboardStanding(). */
export function buildLeaderboardEntries(
  data: LeaderboardSource,
  eventId: string,
  usernameOf: (userId: string) => string
): LeaderboardEntry[] {
  const event = data.events.find((e) => e.id === eventId);
  const sales = data.transactions.filter((tx) => tx.event_id === eventId);
  const computed = event ? scoreParticipants(sales, scoringRules(event)) : new Map<string, number>();
  const firstPurchases = new Map<string, number>();
  for (const tx of sales) {
    if (tx.participant_id === null || tx.status !== 'completed') continue;
    const at = Date.parse(tx.created_at);
    firstPurchases.set(tx.participant_id, Math.min(at, firstPurchases.get(tx.participant_id) ?? at));
  }
  const stampCounts = new Map<string, number>();
  for (const stamp of data.stamps) {
    if (stamp.event_id !== eventId) continue;
    stampCounts.set(stamp.participant_id, (stampCounts.get(stamp.participant_id) ?? 0) + 1);
  }
  return data.event_participants
    .filter((p) => p.event_id === eventId)
    .map((p) => ({
      participant_id: p.id,
      event_id: p.event_id,
      user_id: p.user_id,
      username: usernameOf(p.user_id),
      points: p.leaderboard_points ?? computed.get(p.id) ?? 0,
      leaderboard_idr: p.leaderboard_idr,
      streak_expires_at: p.streak_expires_at,
      stamps_count: p.stamps_count ?? stampCounts.get(p.id) ?? 0,
      first_purchase_ms: firstPurchases.get(p.id) ?? null,
      rank_position: 0,
    }));
}

const POINTS_FORMAT = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 0 });

/** 1250 -> "1.250 pts" */
export function formatPoints(points: number): string {
  return `${POINTS_FORMAT.format(points)} pts`;
}
