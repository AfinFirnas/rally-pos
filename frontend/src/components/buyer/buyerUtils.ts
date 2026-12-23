import { useEffect, useState } from 'react';
import { computeLeaderboardStanding } from '../../features/sales/ledgerEngine';
import type {
  ClientDataset,
  EventBooth,
  EventParticipant,
  LeaderboardEntry,
} from '../../types/types';

export type AlbumFilter = 'all' | 'unlocked' | 'remaining' | 'bounty';
export type EventTransaction = ClientDataset['transactions'][number];
export type EventStamp = ClientDataset['stamps'][number];
export type LeaderboardStanding = ReturnType<typeof computeLeaderboardStanding>;

export interface ColdBountyState {
  isActive: boolean;
  remainingMs: number | null;
}

export interface StreakInfo {
  isActive: boolean;
  remainingMs: number;
  progressPct: number;
  distinctLast60m: number;
}

const SIXTY_MINUTES_MS = 60 * 60_000;
const CLOCK_TICK_MS = 1000;

export function formatCountdownMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function getColdBountyState(booth: EventBooth, nowMs: number): ColdBountyState {
  if (!booth.is_cold_bounty) {
    return { isActive: false, remainingMs: null };
  }
  const expiresMs = booth.cold_bounty_expires_at ? Date.parse(booth.cold_bounty_expires_at) : null;
  const remainingMs = expiresMs !== null ? Math.max(0, expiresMs - nowMs) : null;
  const isActive = remainingMs === null || remainingMs > 0;
  return { isActive, remainingMs };
}

/** Ticks every second only while live countdown timers are present. */
export function useLiveClock(enabled: boolean): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!enabled) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), CLOCK_TICK_MS);
    return () => window.clearInterval(id);
  }, [enabled]);

  return nowMs;
}

export function computeEventStanding(
  dataset: ClientDataset,
  eventId: string,
  userNameMap: ReadonlyMap<string, string>,
  participantId: string | undefined
): LeaderboardStanding {
  const stampCountByParticipant = new Map<string, number>();
  for (const stamp of dataset.stamps) {
    if (stamp.event_id !== eventId) continue;
    stampCountByParticipant.set(
      stamp.participant_id,
      (stampCountByParticipant.get(stamp.participant_id) ?? 0) + 1
    );
  }

  const entries: LeaderboardEntry[] = dataset.event_participants
    .filter((p) => p.event_id === eventId)
    .map((p) => ({
      participant_id: p.id,
      event_id: p.event_id,
      user_id: p.user_id,
      username: userNameMap.get(p.user_id) ?? 'Visitor',
      leaderboard_idr: p.leaderboard_idr,
      streak_expires_at: p.streak_expires_at,
      stamps_count: stampCountByParticipant.get(p.id) ?? 0,
      rank_position: 0,
    }));

  return computeLeaderboardStanding(entries, participantId);
}

export function computeStreakInfo(
  participant: EventParticipant | null,
  participantTxs: readonly EventTransaction[],
  nowMs: number
): StreakInfo {
  if (!participant) {
    return { isActive: false, remainingMs: 0, progressPct: 0, distinctLast60m: 0 };
  }

  const expiresMs = participant.streak_expires_at ? Date.parse(participant.streak_expires_at) : 0;
  const remainingMs = Math.max(0, expiresMs - nowMs);
  const isActive = remainingMs > 0;

  const windowStartMs = nowMs - SIXTY_MINUTES_MS;
  const distinctRecentBooths = new Set<string>();
  for (const tx of participantTxs) {
    if (tx.status !== 'completed') continue;
    const txMs = Date.parse(tx.created_at);
    if (txMs >= windowStartMs && txMs <= nowMs) {
      distinctRecentBooths.add(tx.tenant_event_id);
    }
  }

  return {
    isActive,
    remainingMs,
    progressPct: isActive ? Math.min(100, (remainingMs / SIXTY_MINUTES_MS) * 100) : 0,
    distinctLast60m: distinctRecentBooths.size,
  };
}