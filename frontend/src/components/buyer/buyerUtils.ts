import type { ClientDataset, EventBooth } from '../../types/types';

export type AlbumFilter = 'all' | 'unlocked' | 'remaining' | 'bounty';
export type EventTransaction = ClientDataset['transactions'][number];
export type EventStamp = ClientDataset['stamps'][number];

export function formatCountdownMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

type BountyFields = Pick<EventBooth, 'is_cold_bounty' | 'cold_bounty_expires_at'>;

/** When the booth's Gold Spotlight ends (ms); null = no spotlight, or no end time. */
export function coldBountyEndsAt(booth: BountyFields): number | null {
  return booth.is_cold_bounty && booth.cold_bounty_expires_at
    ? Date.parse(booth.cold_bounty_expires_at)
    : null;
}

export function isColdBountyActive(booth: BountyFields, nowMs: number): boolean {
  const endsAt = coldBountyEndsAt(booth);
  return booth.is_cold_bounty && (endsAt === null || endsAt > nowMs);
}
