// ============================================================================
// Fanmeet board rules: order, gaps, supporter tiers, anonymous names and the
// copy built from them. Pure functions, shared by the live app and Demo Mode.
//
// Mirror of backend/app/domain/fanmeet_rules.py: keep both in sync.
//
// Board order: highest total first; equal totals go to whoever bought first,
// then to the lower user id, so two supporters never share a rank.
// ============================================================================

import { formatIdr } from '../sales/ledgerEngine';
import type { SupporterBoardVisibility, SupporterTier } from '../../types/types';
import type { FanmeetStanding } from './fanmeetContracts';

/** How many supporters each visibility shows to the public. */
export const PUBLIC_BOARD_SIZE: Readonly<Record<SupporterBoardVisibility, number>> = {
  private: 0,
  top3: 3,
  top10: 10,
  top20: 20,
};

export const MAX_SUPPORTER_TIERS = 5;
export const TIER_NAME_MAX_LENGTH = 24;
export const GOAL_LABEL_MAX_LENGTH = 60;
/** Largest sale, goal or tier the API accepts (MAX_SALE_IDR in the backend). */
export const MAX_RUPIAH_SETTING = 99_999_999_999;

/** Amounts on a fanmeet board are always exact: "Rp 1.850.000". */
export const formatRupiah = formatIdr;

// ----------------------------------------------------------------------------
// Order and gaps
// ----------------------------------------------------------------------------
/**
 * One supporter's place on a board. Somebody who has not bought yet has a
 * total of 0 and no first purchase: they lose every tie.
 */
export interface BoardStanding {
  totalIdr: number;
  firstPurchaseMs: number | null;
  userId: string;
}

function winsTie(mine: BoardStanding, other: BoardStanding): boolean {
  if (mine.firstPurchaseMs === null) return false;
  if (other.firstPurchaseMs === null) return true;
  if (mine.firstPurchaseMs !== other.firstPurchaseMs) return mine.firstPurchaseMs < other.firstPurchaseMs;
  return mine.userId < other.userId;
}

export function isAhead(mine: BoardStanding, other: BoardStanding): boolean {
  return mine.totalIdr !== other.totalIdr ? mine.totalIdr > other.totalIdr : winsTie(mine, other);
}

/** Array.sort() comparator: rank #1 first. */
export function compareStandings(a: BoardStanding, b: BoardStanding): number {
  if (a.userId === b.userId) return 0;
  return isAhead(a, b) ? -1 : 1;
}

/**
 * The least extra spend that puts `mine` ahead of `ahead`. Reaching the same
 * total is enough for the earlier buyer; the later one needs one Rupiah more.
 */
export function rupiahToOvertake(mine: BoardStanding, ahead: BoardStanding): number {
  if (isAhead(mine, ahead)) return 0;
  return ahead.totalIdr - mine.totalIdr + (winsTie(mine, ahead) ? 0 : 1);
}

/**
 * The least extra spend that puts `mine` on a public Top N board. `lastShown`
 * is the supporter at rank N, or null while the board still has free places:
 * then any purchase is enough.
 */
export function rupiahToEnterBoard(mine: BoardStanding, lastShown: BoardStanding | null): number {
  if (lastShown) return rupiahToOvertake(mine, lastShown);
  return mine.totalIdr > 0 ? 0 : 1;
}

// ----------------------------------------------------------------------------
// Supporter tiers
// ----------------------------------------------------------------------------
export const DEFAULT_SUPPORTER_TIERS: readonly SupporterTier[] = [
  { name: 'Fan', min_spend_idr: 50_000 },
  { name: 'Super Fan', min_spend_idr: 150_000 },
  { name: 'VIP', min_spend_idr: 350_000 },
  { name: 'Top Oshi', min_spend_idr: 750_000 },
];

/** What is wrong with these tiers, in words a seller can act on; null when they are fine. */
export function supporterTiersError(tiers: readonly SupporterTier[]): string | null {
  if (tiers.length < 1 || tiers.length > MAX_SUPPORTER_TIERS) {
    return `Use 1 to ${MAX_SUPPORTER_TIERS} supporter tiers.`;
  }
  if (tiers.some((tier) => !tier.name.trim())) return 'Tier name cannot be empty.';
  if (tiers.some((tier) => tier.name.trim().length > TIER_NAME_MAX_LENGTH)) {
    return `Tier name must be at most ${TIER_NAME_MAX_LENGTH} characters.`;
  }
  if (tiers.some((tier) => !Number.isSafeInteger(tier.min_spend_idr) || tier.min_spend_idr <= 0)) {
    return 'Every tier needs a minimum spend above Rp 0.';
  }
  if (tiers.some((tier) => tier.min_spend_idr > MAX_RUPIAH_SETTING)) {
    return `A tier can be at most ${formatRupiah(MAX_RUPIAH_SETTING)}.`;
  }
  if (tiers.some((tier, i) => i > 0 && tiers[i - 1].min_spend_idr >= tier.min_spend_idr)) {
    return 'Each tier must need more Rupiah than the one before it.';
  }
  if (new Set(tiers.map((tier) => tier.name.trim().toLowerCase())).size !== tiers.length) {
    return 'Tier names must be different.';
  }
  return null;
}

/** A brand's own tiers, or the defaults when it has none (or unusable ones). */
export function supporterTiers(stored: readonly SupporterTier[] | null | undefined): readonly SupporterTier[] {
  return stored && stored.length > 0 && supporterTiersError(stored) === null ? stored : DEFAULT_SUPPORTER_TIERS;
}

/** The highest tier the total reaches; null below the first one. */
export function resolveTier(totalIdr: number, tiers: readonly SupporterTier[]): SupporterTier | null {
  return tiers.reduce<SupporterTier | null>(
    (best, tier) =>
      totalIdr >= tier.min_spend_idr && (!best || tier.min_spend_idr > best.min_spend_idr) ? tier : best,
    null
  );
}

/** Badge strength 0 (first tier) to 3 (top tier), whatever the number of tiers. */
export function tierLevel(tierName: string, tiers: readonly SupporterTier[]): 0 | 1 | 2 | 3 {
  const index = tiers.findIndex((tier) => tier.name === tierName);
  if (index <= 0) return tiers.length === 1 && index === 0 ? 3 : 0;
  return Math.round((index / (tiers.length - 1)) * 3) as 0 | 1 | 2 | 3;
}

// ----------------------------------------------------------------------------
// Names
// ----------------------------------------------------------------------------
export interface PublicIdentity {
  display_name: string;
  avatar_url: string | null;
  is_anonymous: boolean;
}

/** Name and photo as shown on a board. The photo would identify an anonymous visitor too. */
export function publicIdentity(
  rank: number,
  user: { username: string; avatar_url?: string | null; anonymous_leaderboard?: boolean }
): PublicIdentity {
  return user.anonymous_leaderboard
    ? { display_name: `Anonymous Supporter #${rank}`, avatar_url: null, is_anonymous: true }
    : { display_name: user.username, avatar_url: user.avatar_url || null, is_anonymous: false };
}

// ----------------------------------------------------------------------------
// Copy
// ----------------------------------------------------------------------------
export interface GoalProgress {
  /** 0 to 100, rounded down: 100 only when the goal is really reached. */
  percent: number;
  reached: boolean;
  remainingIdr: number;
}

export function goalProgress(raisedIdr: number, targetIdr: number): GoalProgress {
  const raised = Math.max(0, raisedIdr);
  return {
    percent: targetIdr > 0 ? Math.min(100, Math.floor((raised / targetIdr) * 100)) : 0,
    reached: targetIdr > 0 && raised >= targetIdr,
    remainingIdr: Math.max(0, targetIdr - raised),
  };
}

export interface StandingMessage {
  headline: string;
  /** A second line for someone ranked below the public board. */
  detail: string | null;
}

/**
 * "You're #6 — Rp 45.000 away from #5". null while the board is private.
 * Nobody can move up any more once the event has `ended`: then only the final rank.
 */
export function standingMessage(standing: FanmeetStanding, ended = false): StandingMessage | null {
  if (standing.visibility === 'private') return null;
  if (ended) return standing.rank === null ? null : { headline: `You finished #${standing.rank}`, detail: null };
  const board = `Top ${standing.board_size}`;
  const toBoard = standing.gap_to_board_idr ?? 0;

  if (standing.rank === null) {
    // Rp 1 means there are free places: any purchase is enough.
    return {
      headline: toBoard <= 1 ? `Any purchase here puts you in the ${board}` : `${formatRupiah(toBoard)} away from entering ${board}`,
      detail: null,
    };
  }
  if (standing.rank === 1) return { headline: 'You’re #1 — Leading the board!', detail: null };
  return {
    headline: `You’re #${standing.rank} — ${formatRupiah(standing.gap_to_next_rank_idr ?? 0)} away from #${standing.rank - 1}`,
    detail: toBoard > 0 ? `${formatRupiah(toBoard)} away from entering ${board}` : null,
  };
}
