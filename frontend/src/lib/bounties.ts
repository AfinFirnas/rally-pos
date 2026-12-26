import type { EventChatMessage, TenantEvent } from '../types/types';

/**
 * Gold and Hidden Bounties are off unless VITE_ENABLE_BOUNTIES=true, like
 * ENABLE_BOUNTIES on the server. Stored bounty data is kept, never shown.
 */
export function isBountiesEnabled(flag: unknown = import.meta.env?.VITE_ENABLE_BOUNTIES): boolean {
  return typeof flag === 'string' && flag.trim().toLowerCase() === 'true';
}

/** The server's answer while they are off (backend events/routes/bounties.py). */
export const BOUNTIES_DISABLED_MESSAGE = 'Bounties are switched off.';

type BountyFields = Pick<
  TenantEvent,
  | 'is_cold_bounty'
  | 'cold_bounty_expires_at'
  | 'cold_bounty_multiplier'
  | 'is_hidden_bounty'
  | 'hidden_bounty_bonus_idr'
>;

const NO_BOUNTY: BountyFields = {
  is_cold_bounty: false,
  cold_bounty_expires_at: null,
  cold_bounty_multiplier: null,
  is_hidden_bounty: false,
  hidden_bounty_bonus_idr: 0,
};

/** A booth as the app may show and charge it: no bounty while they are off. */
export function withoutDisabledBounties<T extends BountyFields>(booth: T): T {
  return isBountiesEnabled() ? booth : { ...booth, ...NO_BOUNTY };
}

/** "GOLD COLD-BOOTH BOUNTY LIVE (30m): …" stays pinned after the bounty is gone. */
export function isBountyAnnouncement(
  message: Pick<EventChatMessage, 'message_type' | 'announcement_text'>
): boolean {
  return (
    message.message_type === 'admin_announcement' &&
    Boolean(message.announcement_text?.startsWith('GOLD COLD-BOOTH BOUNTY LIVE'))
  );
}
