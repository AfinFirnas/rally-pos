import type React from 'react';
import { Crown, Flame, Trophy, Zap } from 'lucide-react';
import { participantPoints } from '../../features/sales/scoring';
import { buildEventBooths } from '../../lib/booths';
import type { ClientDataset, EventBooth } from '../../types/types';

export type AppUser = ClientDataset['users'][number];
export type ProfileParticipant = ClientDataset['event_participants'][number];
export type ProfileEvent = ClientDataset['events'][number];
export type ProfileStamp = ClientDataset['stamps'][number];

export interface BadgeDefinition {
  id: string;
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  accentClass: string;
}

export interface EventAlbumEntry {
  event: ProfileEvent;
  participant: ProfileParticipant | null;
  /** Leaderboard points at this event. */
  points: number;
  myBooth: EventBooth | null;
  stamps: ProfileStamp[];
  eventBooths: EventBooth[];
}

export interface GlobalProfileStats {
  lifetimeActualSpentIdr: number;
  eventsAttendedCount: number;
  uniqueBoothsStampedCount: number;
  earnedBadgeSet: Set<string>;
  lifetimeMerchantSalesIdr: number;
  totalMerchantOrders: number;
  merchantAvgOrderIdr: number;
  totalBoothStampsIssued: number;
  merchantBadges: string[];
  eventAlbums: EventAlbumEntry[];
}

const PATRON_SPEND_THRESHOLD_IDR = 1_000_000;
const MERCHANT_SALES_MILESTONE_IDR = 1_000_000;
const MERCHANT_STAMPS_MILESTONE = 5;
const STREAK_MULTIPLIER_THRESHOLD = 1.25;

export const BUYER_TROPHY_BADGES: readonly BadgeDefinition[] = [
  {
    id: 'Completionist',
    title: 'Completionist',
    description: 'Collected every participating booth stamp in an event album.',
    icon: Trophy,
    accentClass: 'border-gold/50 bg-surface tint-gold text-gold-ink',
  },
  {
    id: 'Speedrunner Streak',
    title: 'Speedrunner Streak',
    description: 'Visited 3 distinct booths within 60 minutes to trigger 1.25x.',
    icon: Flame,
    accentClass: 'border-gold/50 bg-surface tint-gold text-gold-ink',
  },
  {
    id: 'Bounty Hunter',
    title: 'Bounty Hunter',
    description: 'Purchased from a Gold Cold-Booth or Secret Hourly Bounty booth.',
    icon: Zap,
    accentClass: 'border-gold/50 bg-surface tint-gold text-gold-ink',
  },
  {
    id: 'Patron Whale',
    title: 'Event Patron',
    description: 'Spent Rp 1.000.000+ supporting creators at convention booths.',
    icon: Crown,
    accentClass: 'border-brand/50 bg-surface tint-brand text-brand-highlight',
  },
];

const EMPTY_PROFILE_STATS: GlobalProfileStats = {
  lifetimeActualSpentIdr: 0,
  eventsAttendedCount: 0,
  uniqueBoothsStampedCount: 0,
  earnedBadgeSet: new Set<string>(),
  lifetimeMerchantSalesIdr: 0,
  totalMerchantOrders: 0,
  merchantAvgOrderIdr: 0,
  totalBoothStampsIssued: 0,
  merchantBadges: [],
  eventAlbums: [],
};

export function computeGlobalProfileStats(
  currentUser: AppUser | null,
  dataset: ClientDataset,
  userParticipants: readonly ProfileParticipant[],
  userBooths: readonly EventBooth[]
): GlobalProfileStats {
  if (!currentUser) return EMPTY_PROFILE_STATS;

  const participantByEvent = new Map(userParticipants.map((p) => [p.event_id, p]));
  const boothByEvent = new Map(userBooths.map((b) => [b.event_id, b]));
  const participantIds = new Set(userParticipants.map((p) => p.id));
  const boothIds = new Set(userBooths.map((b) => b.id));

  const computedActualSpent = userParticipants.reduce((sum, p) => sum + p.actual_spent_idr, 0);
  const lifetimeActualSpentIdr = Math.max(
    currentUser.lifetime_actual_spent_idr,
    computedActualSpent
  );

  const joinedEventIds = new Set<string>([
    ...userParticipants.map((p) => p.event_id),
    ...userBooths.map((b) => b.event_id),
  ]);

  // Index user's stamps by event and count booth stamps per event in a single pass
  const stampsByEvent = new Map<string, ProfileStamp[]>();
  const boothStampsCountByEvent = new Map<string, number>();
  const uniqueBoothIds = new Set<string>();

  for (const stamp of dataset.stamps) {
    if (!participantIds.has(stamp.participant_id)) continue;

    const list = stampsByEvent.get(stamp.event_id);
    if (list) list.push(stamp);
    else stampsByEvent.set(stamp.event_id, [stamp]);

    if (stamp.stamp_type === 'booth' && stamp.tenant_event_id !== null) {
      uniqueBoothIds.add(stamp.tenant_event_id);
      boothStampsCountByEvent.set(
        stamp.event_id,
        (boothStampsCountByEvent.get(stamp.event_id) ?? 0) + 1
      );
    }
  }

  // Count total participating booths per event in a single pass
  const totalBoothsByEvent = new Map<string, number>();
  for (const te of dataset.tenant_events) {
    totalBoothsByEvent.set(te.event_id, (totalBoothsByEvent.get(te.event_id) ?? 0) + 1);
  }

  const earnedBadgeSet = new Set<string>(currentUser.earned_badges);
  if (lifetimeActualSpentIdr >= PATRON_SPEND_THRESHOLD_IDR) {
    earnedBadgeSet.add('Patron Whale');
  }

  let hasBountyTx = false;
  let hasStreakTx = false;
  let totalMerchantOrders = 0;

  for (const tx of dataset.transactions) {
    if (tx.status !== 'completed') continue;

    if (tx.participant_id !== null && participantIds.has(tx.participant_id)) {
      if (tx.multiplier_applied > 1.0 || tx.hit_hidden_bounty) hasBountyTx = true;
      if (tx.multiplier_applied >= STREAK_MULTIPLIER_THRESHOLD) hasStreakTx = true;
    }

    if (boothIds.has(tx.tenant_event_id)) {
      totalMerchantOrders += 1;
    }
  }

  if (hasBountyTx) earnedBadgeSet.add('Bounty Hunter');
  if (hasStreakTx || userParticipants.some((p) => p.streak_expires_at !== null)) {
    earnedBadgeSet.add('Speedrunner Streak');
  }

  for (const p of userParticipants) {
    const totalEventBooths = totalBoothsByEvent.get(p.event_id) ?? 0;
    const stampedHere = boothStampsCountByEvent.get(p.event_id) ?? 0;
    if (totalEventBooths > 0 && stampedHere >= totalEventBooths) {
      earnedBadgeSet.add('Completionist');
      break;
    }
  }

  // Merchant lifetime analytics (strictly unmultiplied real sales)
  const computedSales = userBooths.reduce((sum, b) => sum + b.event_sales_idr, 0);
  const lifetimeMerchantSalesIdr = Math.max(currentUser.lifetime_sales_idr, computedSales);
  const merchantAvgOrderIdr =
    totalMerchantOrders > 0 ? Math.round(lifetimeMerchantSalesIdr / totalMerchantOrders) : 0;
  const totalBoothStampsIssued = userBooths.reduce((sum, b) => sum + b.unique_stamps_count, 0);

  const merchantBadges: string[] = [];
  if (totalMerchantOrders >= 1) merchantBadges.push('First Checkout');
  if (totalBoothStampsIssued >= MERCHANT_STAMPS_MILESTONE) {
    merchantBadges.push('5+ Rally Stamps Issued');
  }
  if (lifetimeMerchantSalesIdr >= MERCHANT_SALES_MILESTONE_IDR) {
    merchantBadges.push('Rp 1M+ Booth Club');
  }
  if (currentUser.earned_badges.includes('Top Booth Seller')) {
    merchantBadges.push('Top Booth Seller');
  }

  const eventAlbums: EventAlbumEntry[] = dataset.events
    .filter((ev) => joinedEventIds.has(ev.id))
    .sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === 'active' ? -1 : 1;
    })
    .map((ev) => {
      const participant = participantByEvent.get(ev.id) ?? null;
      return {
        event: ev,
        participant,
        points: participant ? participantPoints(participant, ev, dataset.transactions) : 0,
        myBooth: boothByEvent.get(ev.id) ?? null,
        stamps: stampsByEvent.get(ev.id) ?? [],
        eventBooths: buildEventBooths(dataset, ev.id),
      };
    });

  return {
    lifetimeActualSpentIdr,
    eventsAttendedCount: Math.max(currentUser.events_count, joinedEventIds.size),
    uniqueBoothsStampedCount: uniqueBoothIds.size,
    earnedBadgeSet,
    lifetimeMerchantSalesIdr,
    totalMerchantOrders,
    merchantAvgOrderIdr,
    totalBoothStampsIssued,
    merchantBadges,
    eventAlbums,
  };
}