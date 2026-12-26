/** Contracts of the fanmeet page (backend/app/schema_modules/fanmeet.py). */
import type { EventStatus, SupporterBoardVisibility, SupporterTier, Tenant } from '../../types/types';
import type { SupporterScope } from '../sales/supporterContracts';

export const FANMEET_BOOTH_NOT_FOUND_MESSAGE = 'This booth was not found at this event.';

export interface FanmeetSupporter {
  rank: number;
  /** "Anonymous Supporter #N" for visitors who opted out of leaderboards. */
  display_name: string;
  avatar_url: string | null;
  is_anonymous: boolean;
  total_spend_idr: number;
  tier: string | null;
}

/**
 * GET /api/events/{event_id}/booths/{booth_id}/fanmeet: the same for everyone,
 * signed in or not. A private board has no supporters, count, goal or tiers.
 */
export interface FanmeetBoard {
  event_id: string;
  event_name: string;
  event_status: EventStatus;
  booth_id: string;
  booth_number: string;
  brand_name: string;
  image_url: string | null;
  scope: SupporterScope;
  visibility: SupporterBoardVisibility;
  /** How many places the seller shows; 0 while private. */
  board_size: number;
  supporter_count: number | null;
  goal: { label: string; target_idr: number; raised_idr: number } | null;
  tiers: SupporterTier[];
  supporters: FanmeetSupporter[];
}

/** GET .../fanmeet/me: the signed-in visitor. All null while the board is private. */
export interface FanmeetStanding {
  scope: SupporterScope;
  visibility: SupporterBoardVisibility;
  board_size: number;
  /** null = no purchase at this booth yet. */
  rank: number | null;
  total_spend_idr: number | null;
  tier: string | null;
  /** Extra spend to pass the next rank; null for #1 and without a rank. */
  gap_to_next_rank_idr: number | null;
  /** Extra spend to get on the public Top N; 0 when already on it. */
  gap_to_board_idr: number | null;
}

export interface FanmeetGoal {
  target_idr: number;
  label: string;
}

/** The seller's settings, one set per brand. */
export interface FanmeetSettings {
  supporter_board_visibility: SupporterBoardVisibility;
  fanmeet_goal: FanmeetGoal | null;
  supporter_tiers: SupporterTier[];
  uses_default_tiers: boolean;
}

/** PATCH body: omitted fields stay. null removes the goal / goes back to the default tiers. */
export interface FanmeetSettingsChange {
  supporter_board_visibility?: SupporterBoardVisibility;
  fanmeet_goal?: FanmeetGoal | null;
  supporter_tiers?: SupporterTier[] | null;
}

/** The brand as the rest of the app reads it, after its settings were saved. */
export const withFanmeetSettings = (brand: Tenant, saved: FanmeetSettings): Tenant => ({
  ...brand,
  supporter_board_visibility: saved.supporter_board_visibility,
  fanmeet_goal_target_idr: saved.fanmeet_goal?.target_idr ?? null,
  fanmeet_goal_label: saved.fanmeet_goal?.label ?? null,
  supporter_tiers: saved.uses_default_tiers ? null : saved.supporter_tiers,
});

export function fanmeetPath(eventId: string, boothId: string): string {
  return `/events/${encodeURIComponent(eventId)}/booths/${encodeURIComponent(boothId)}/fanmeet`;
}

export function fanmeetUrl(eventId: string, boothId: string, origin: string = window.location.origin): string {
  return `${origin}${fanmeetPath(eventId, boothId)}`;
}
