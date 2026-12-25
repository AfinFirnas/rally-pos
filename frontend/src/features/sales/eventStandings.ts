/**
 * Event leaderboard in exact Rupiah: mirror of compute_leaderboard_standing in
 * backend/app/sales/rules.py (keep both in sync).
 *
 * A visitor's total is their confirmed, non-voided spend at the event. It has
 * one source, eventSpendIdr(), so My Pass, the leaderboard, the profile and the
 * receipts can never disagree. Never show `actual_spent_idr` as a total: the
 * server masks it to 0 for other people.
 */
import type { EventParticipant, LeaderboardEntry, Stamp, Transaction } from '../../types/types';

type Sale = Pick<
  Transaction,
  'event_id' | 'participant_id' | 'actual_amount_idr' | 'status' | 'created_at'
>;

interface VisitorSales {
  totalIdr: number;
  firstPurchaseMs: number;
}

/** Confirmed sales per participant id. Voided sales and unclaimed walk-ups count for nobody. */
function salesByVisitor(transactions: readonly Sale[]): Map<string, VisitorSales> {
  const visitors = new Map<string, VisitorSales>();
  for (const tx of transactions) {
    if (tx.status !== 'completed' || tx.participant_id === null) continue;
    const at = Date.parse(tx.created_at);
    const seen = visitors.get(tx.participant_id);
    visitors.set(tx.participant_id, {
      totalIdr: (seen?.totalIdr ?? 0) + tx.actual_amount_idr,
      firstPurchaseMs: Math.min(at, seen?.firstPurchaseMs ?? at),
    });
  }
  return visitors;
}

/**
 * What a visitor spent at the event: the server's total when it sent one (it
 * sees every sale), otherwise the sum of the sales at hand (Demo Mode, or the
 * visitor's own receipts on an API before migration 018).
 */
export function eventSpendIdr(
  participant: Pick<EventParticipant, 'id' | 'total_spend_idr'>,
  transactions: readonly Sale[]
): number {
  if (typeof participant.total_spend_idr === 'number') return participant.total_spend_idr;
  let total = 0;
  for (const tx of transactions) {
    if (tx.participant_id === participant.id && tx.status === 'completed') total += tx.actual_amount_idr;
  }
  return total;
}

export interface StandingsSource {
  event_participants: readonly EventParticipant[];
  stamps: readonly Stamp[];
  transactions: readonly Transaction[];
}

/** One event's leaderboard rows, for computeLeaderboardStanding(). */
export function buildLeaderboardEntries(
  data: StandingsSource,
  eventId: string,
  usernameOf: (userId: string) => string
): LeaderboardEntry[] {
  const sales = salesByVisitor(data.transactions.filter((tx) => tx.event_id === eventId));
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
      total_spend_idr: p.total_spend_idr ?? sales.get(p.id)?.totalIdr ?? 0,
      stamps_count: p.stamps_count ?? stampCounts.get(p.id) ?? 0,
      first_purchase_ms: sales.get(p.id)?.firstPurchaseMs ?? null,
      rank_position: p.rank_position ?? 0,
      gap_to_next_rank_idr: p.gap_to_next_rank_idr ?? null,
    }));
}

/** Between equal totals: more booth stamps, then the earliest first purchase, then the lower user id. */
function compareTied(a: LeaderboardEntry, b: LeaderboardEntry): number {
  const firstA = a.first_purchase_ms ?? Number.MAX_SAFE_INTEGER;
  const firstB = b.first_purchase_ms ?? Number.MAX_SAFE_INTEGER;
  return (
    b.stamps_count - a.stamps_count ||
    firstA - firstB ||
    (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0)
  );
}

function rankEntries(entries: readonly LeaderboardEntry[]): LeaderboardEntry[] {
  // The server ranked everybody: keep its order, it knows every first purchase.
  if (entries.every((e) => e.rank_position > 0)) {
    return [...entries].sort((a, b) => a.rank_position - b.rank_position);
  }
  const ordered = [...entries].sort((a, b) => b.total_spend_idr - a.total_spend_idr || compareTied(a, b));
  return ordered.map((entry, idx) => {
    const ahead = idx > 0 ? ordered[idx - 1] : null;
    return {
      ...entry,
      rank_position: idx + 1,
      // Reaching the same total is enough for whoever wins the tie.
      gap_to_next_rank_idr: ahead
        ? ahead.total_spend_idr - entry.total_spend_idr + (compareTied(entry, ahead) < 0 ? 0 : 1)
        : null,
    };
  });
}

export interface LeaderboardStanding {
  ranked: LeaderboardEntry[];
  top10: LeaderboardEntry[];
  targetEntry: LeaderboardEntry | null;
  leaderAhead: LeaderboardEntry | null;
}

/**
 * The event leaderboard, best first, and where one visitor stands on it.
 * `targetEntry.gap_to_next_rank_idr` is the least extra spend that passes
 * `leaderAhead` (null for #1).
 */
export function computeLeaderboardStanding(
  entries: readonly LeaderboardEntry[],
  targetParticipantId?: string
): LeaderboardStanding {
  const ranked = rankEntries(entries);
  const targetIndex = targetParticipantId
    ? ranked.findIndex((e) => e.participant_id === targetParticipantId)
    : -1;
  return {
    ranked,
    top10: ranked.slice(0, 10),
    targetEntry: ranked[targetIndex] ?? null,
    leaderAhead: targetIndex > 0 ? ranked[targetIndex - 1] : null,
  };
}

/**
 * Whether the data at hand can rank an event. Demo Mode has every sale. A live
 * visitor sees only their own, so the server's totals are needed: an API before
 * migration 018 sends none.
 */
export function canRankEvent(data: StandingsSource, eventId: string, isDemoMode: boolean): boolean {
  return (
    isDemoMode ||
    data.event_participants.some((p) => p.event_id === eventId && typeof p.total_spend_idr === 'number')
  );
}
