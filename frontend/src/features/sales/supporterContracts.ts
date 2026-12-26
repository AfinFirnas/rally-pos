/** Contracts of /api/booths/{booth_id}/supporters (backend/app/sales/routes/supporters.py). */
import type { FanmeetSettings } from '../fanmeet/fanmeetContracts';
import type { SupporterBoardVisibility } from '../../types/types';

/** all_time = every event of the same brand. */
export type SupporterScope = 'event' | 'all_time';

export const PERK_NOTE_MAX_LENGTH = 140;
export const NOT_A_SUPPORTER_MESSAGE = 'This visitor is not on this supporter board.';

export interface BoothSupporter {
  rank: number;
  user_id: string;
  /** "Anonymous Supporter #N" for visitors who opted out of leaderboards. */
  display_name: string;
  avatar_url: string | null;
  is_anonymous: boolean;
  /** The three totals are null for a device in Cashier Mode. */
  total_spend_idr: number | null;
  /** Supporter tier reached; null / missing below the first one. */
  tier?: string | null;
  transaction_count: number | null;
  items_count: number | null;
  last_visit_at: string;
  perk_claimed: boolean;
  perk_note: string | null;
}

export interface BoothSupportersResponse {
  booth_id: string;
  event_id: string;
  scope: SupporterScope;
  visibility: SupporterBoardVisibility;
  /** Fanmeet goal and tiers. Missing on APIs before Phase 19, null in Cashier Mode. */
  settings?: FanmeetSettings | null;
  supporters: BoothSupporter[];
}

export interface PublicSupporter {
  rank: number;
  display_name: string;
  avatar_url: string | null;
  total_spend_idr: number;
  is_current_user: boolean;
}

/** What signed-in visitors get: empty when the seller keeps the board private. */
export interface PublicSupportersResponse {
  visibility: SupporterBoardVisibility;
  supporters: PublicSupporter[];
}

/** Omitted fields stay as they are; perk_note null or "" clears the note. */
export interface UpdateSupporterPerkRequest {
  perk_claimed?: boolean;
  perk_note?: string | null;
}

export interface SupporterPerkResponse {
  user_id: string;
  scope: SupporterScope;
  perk_claimed: boolean;
  perk_note: string | null;
  claimed_at: string | null;
}
