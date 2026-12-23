import { isAnonymousHandle } from '../../features/identity/accountSettings';
import type { ClientDataset, LeaderboardEntry } from '../../types/types';

export interface PodiumStyle {
  card: string;
  ring: string;
  medal: string;
  amount: string;
}

const PODIUM_STYLES: Record<1 | 2 | 3, PodiumStyle> = {
  1: {
    card: 'order-1 col-span-2 min-h-[140px] sm:order-2 sm:col-span-1 sm:-mt-3 sm:min-h-[188px] sm:py-6 border-gold/60 bg-surface tint-gold shadow-[0_0_24px_rgba(245,158,11,0.12)]',
    ring: 'sm:ring-2 sm:ring-gold/30',
    medal: 'border border-gold/50 bg-medal-gold-bg text-medal-gold-ink',
    amount: 'text-gold-ink',
  },
  2: {
    card: 'order-2 min-h-[132px] sm:order-1 sm:min-h-[160px] border-line-strong bg-surface tint-silver',
    ring: '',
    medal: 'border border-line-strong bg-medal-silver-bg text-medal-silver-ink',
    amount: 'text-ink',
  },
  3: {
    card: 'order-3 min-h-[132px] sm:min-h-[148px] border-flame-700/60 bg-surface tint-bronze',
    ring: '',
    medal: 'border border-flame-700/50 bg-medal-bronze-bg text-medal-bronze-ink',
    amount: 'text-flame-300',
  },
};

export function getPodiumStyles(rank: number): PodiumStyle {
  if (rank === 1) return PODIUM_STYLES[1];
  if (rank === 2) return PODIUM_STYLES[2];
  return PODIUM_STYLES[3];
}

/** Orders top-3 entries for the sm+ Olympic podium (#2 | #1 | #3). */
export function orderPodiumEntries(top3: readonly LeaderboardEntry[]): LeaderboardEntry[] {
  const r1 = top3.find((e) => e.rank_position === 1);
  const r2 = top3.find((e) => e.rank_position === 2);
  const r3 = top3.find((e) => e.rank_position === 3);
  return [r2, r1, r3].filter((entry): entry is LeaderboardEntry => Boolean(entry));
}

export function formatMaskedDisplayName(username: string): string {
  const trimmed = username.trim();
  if (!trimmed) return 'Visitor';
  if (isAnonymousHandle(trimmed)) return trimmed;

  const spaceParts = trimmed.split(/\s+/);
  if (spaceParts.length >= 2) {
    return `${spaceParts[0]} ${spaceParts[1][0].toUpperCase()}.`;
  }

  const camelParts = trimmed.split(/(?=[A-Z])/).filter(Boolean);
  if (camelParts.length >= 2 && camelParts[0].length >= 2) {
    return `${camelParts[0]} ${camelParts[1][0].toUpperCase()}.`;
  }

  if (trimmed.length <= 3) return `${trimmed[0]}***`;
  return `${trimmed.slice(0, Math.min(5, trimmed.length - 1))}***`;
}

export function buildLocalLeaderboardEntries(
  dataset: ClientDataset,
  eventId: string,
  userMap: ReadonlyMap<string, string>
): LeaderboardEntry[] {
  const stampCountByParticipant = new Map<string, number>();
  for (const stamp of dataset.stamps) {
    if (stamp.event_id !== eventId) continue;
    stampCountByParticipant.set(
      stamp.participant_id,
      (stampCountByParticipant.get(stamp.participant_id) ?? 0) + 1
    );
  }

  return dataset.event_participants
    .filter((p) => p.event_id === eventId)
    .map((p) => ({
      participant_id: p.id,
      event_id: p.event_id,
      user_id: p.user_id,
      username: userMap.get(p.user_id) ?? 'Visitor',
      leaderboard_idr: p.leaderboard_idr,
      streak_expires_at: p.streak_expires_at,
      stamps_count: stampCountByParticipant.get(p.id) ?? 0,
      rank_position: 0,
    }));
}