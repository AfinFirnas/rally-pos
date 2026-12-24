/**
 * Demo Mode walk-up Claim Receipts: mirror of backend/app/sales/claims.py.
 *
 *   demoClaimOrder     a signed-in visitor binds a walk-up sale to their pass
 *   demoRevokeClaim    the booth (or an organizer) undoes a sniped claim and re-issues the QR
 */
import { calculateDualIdrCheckout, evaluateVoidReversal } from './ledgerEngine';
import { upsertById } from '../../lib/booths';
import type { LiveEvent } from '../../lib/liveEvents';
import {
  CLAIM_EXPIRED_MESSAGE,
  CLAIM_NOT_FOUND_MESSAGE,
  CLAIM_TAKEN_MESSAGE,
  CLAIM_TTL_SECONDS,
  CLAIM_VOIDED_MESSAGE,
  NOT_WALK_UP_MESSAGE,
  checkInRequiredMessage,
} from './walkUp';
import { leaderboardHandle } from '../identity/accountSettings';
import { isOrganizer } from '../identity/roles';
import { demoGrantForSale, demoRevokeForSale, demoUnlockedBySale } from '../digital/demoEntitlements';
import { isOpenEvent } from '../events/attendance';
import { enrollVisitor, findPass } from '../events/demoAttendance';
import { demoVerifyPass } from '../events/demoTicketing';
import { ApiHttpError } from '../../services/api/http';
import { hydrateUser, withoutClaimToken } from '../../services/api/localStore';
import { pointsForSale } from './demoCheckout';
import {
  adjustLifetimeTotals,
  createClaimToken,
  findBoothStamp,
  newBoothStamp,
  withBoothTotals,
} from './demoSales';
import {
  NO_ORDER_PERMISSION_MESSAGE,
  ORDER_NOT_FOUND_MESSAGE,
  type ClaimOrderResponse,
  type RevokeClaimResponse,
} from './salesContracts';
import type {
  DemoSeedDataset,
  Event,
  EventParticipant,
  Stamp,
  Tenant,
  TenantEvent,
  Transaction,
} from '../../types/types';

export interface ClaimOutcome {
  response: ClaimOrderResponse;
  /** order.claimed live notice; null when a visitor re-opens their own receipt. */
  notice: { eventId: string; data: Partial<LiveEvent> } | null;
}

export function mergeFlagReasons(existing: string | null, extra: string | null): string | null {
  const parts: string[] = [];
  for (const text of [existing, extra]) {
    for (const part of (text ?? '').split('; ')) {
      const clean = part.trim();
      if (clean && !parts.includes(clean)) parts.push(clean);
    }
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

// ----------------------------------------------------------------------------
// Claim
// ----------------------------------------------------------------------------
/**
 * Bind the walk-up sale behind `claimToken` to `me`'s pass.
 * 404 unknown · 409 claimed by someone else · 410 expired / voided ·
 * 428 no pass for a ticket-only event yet (token not consumed). At an open
 * event the claim creates the pass.
 */
export function demoClaimOrder(
  prev: DemoSeedDataset,
  claimToken: string,
  me: string | null | undefined
): { next: DemoSeedDataset; result: ClaimOutcome } {
  if (!me) throw new ApiHttpError('Please sign in to claim this receipt.', 401);
  const token = claimToken.trim();
  const tx = token ? prev.transactions.find((t) => t.claim_token === token) : undefined;
  if (!tx) throw new ApiHttpError(CLAIM_NOT_FOUND_MESSAGE, 404);
  const event = prev.events.find((e) => e.id === tx.event_id);
  const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
  const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : undefined;
  if (!event || !booth) throw new ApiHttpError(CLAIM_NOT_FOUND_MESSAGE, 404);
  if (tx.status === 'voided') throw new ApiHttpError(CLAIM_VOIDED_MESSAGE, 410);
  const receipt = receiptFor(event, booth, brand);

  if (tx.participant_id) {
    const owner = prev.event_participants.find((p) => p.id === tx.participant_id);
    if (owner && owner.user_id === me) {
      // Re-opening a receipt you already claimed shows it again.
      const stamp = findBoothStamp(prev, { participantId: owner.id, boothId: booth.id }) ?? null;
      const response = {
        ...receipt(tx, owner, prev.transactions, stamp, false, false),
        unlocked_albums: demoUnlockedBySale(prev, tx.id),
      };
      return { next: prev, result: { response, notice: null } };
    }
    throw new ApiHttpError(CLAIM_TAKEN_MESSAGE, 409);
  }
  if (!tx.claim_expires_at || Date.parse(tx.claim_expires_at) <= Date.now()) {
    throw new ApiHttpError(CLAIM_EXPIRED_MESSAGE, 410);
  }
  const nowIso = new Date().toISOString();
  const open = isOpenEvent(event);
  const pass = findPass(prev, event.id, me);
  if (!pass && !open) throw new ApiHttpError(checkInRequiredMessage(event.name), 428);
  const joined = pass ? null : enrollVisitor(prev, event.id, me, nowIso);
  const ds = joined?.next ?? prev;
  const passBeforeCheck = pass ?? (joined as NonNullable<typeof joined>).participant;
  // Phase 12: fresh ticket lookup before binding; a throw here leaves the
  // claim token untouched (nothing is saved), like the backend.
  const ticketCheck = open ? null : demoVerifyPass(passBeforeCheck, 'claim_receipt_qr', true);
  const participant = ticketCheck?.participant ?? passBeforeCheck;

  const existingStamp = Boolean(
    findBoothStamp(ds, { eventId: event.id, participantId: participant.id, boothId: booth.id })
  );
  // Credit as of the moment of sale; no cooldown (the sale already happened).
  const calc = calculateDualIdrCheckout({
    actualAmountIdr: tx.actual_amount_idr,
    event,
    participant,
    booth,
    recentParticipantTransactions: ds.transactions.filter(
      (t) => t.event_id === event.id && t.participant_id === participant.id
    ),
    recentTenantTransactions: [],
    existingBoothStamp: existingStamp,
    now: Date.parse(tx.created_at),
    options: { cooldownSeconds: 0 },
  });

  const claimed: Transaction = {
    ...tx,
    participant_id: participant.id,
    claimed_at: nowIso,
    leaderboard_amount_idr: calc.leaderboardAmountIdr,
    multiplier_applied: calc.multiplierApplied,
    hit_hidden_bounty: calc.hiddenBounty.triggered,
    hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
    is_flagged: tx.is_flagged || calc.cooldown.isFlagged,
    flag_reason: mergeFlagReasons(tx.flag_reason, calc.cooldown.flagDescription),
  };
  const updatedParticipant: EventParticipant = {
    ...participant,
    actual_spent_idr: participant.actual_spent_idr + calc.actualAmountIdr,
    leaderboard_idr: participant.leaderboard_idr + calc.leaderboardAmountIdr,
    streak_expires_at: calc.newStreakExpiresAt,
    updated_at: nowIso,
  };
  const unlocked = calc.shouldUnlockBoothStamp ? newBoothStamp(event.id, participant.id, booth.id, nowIso) : null;
  const nextTransactions = ds.transactions.map((t) => (t.id === tx.id ? claimed : t));
  const updatedBooth = withBoothTotals(booth, nextTransactions, {
    unique_stamps_count: booth.unique_stamps_count + (unlocked ? 1 : 0),
    updated_at: nowIso,
  });
  const meRecord = ds.users.find((u) => u.id === me);
  const packs = demoGrantForSale(ds, claimed, me, nowIso);
  return {
    next: {
      ...ds,
      digital_entitlements: packs.entitlements,
      transactions: nextTransactions,
      event_participants: ds.event_participants.map((p) => (p.id === participant.id ? updatedParticipant : p)),
      tenant_events: upsertById(ds.tenant_events, updatedBooth),
      stamps: unlocked ? [...ds.stamps, unlocked] : ds.stamps,
      users: adjustLifetimeTotals(ds.users, { visitorUserId: me, amountIdr: calc.actualAmountIdr, direction: 1 }),
    },
    result: {
      response: {
        ...receipt(claimed, updatedParticipant, nextTransactions, unlocked, existingStamp, true),
        joined_event: joined !== null,
        ticket_verification: ticketCheck?.verification ?? null,
        unlocked_albums: packs.unlocked,
      },
      notice: {
        eventId: event.id,
        data: {
          transaction_id: tx.id,
          tenant_event_id: booth.id,
          order_id: tx.id,
          booth_id: booth.id,
          visitor_username: leaderboardHandle(meRecord),
          claimed_at: nowIso,
        } as Partial<LiveEvent>,
      },
    },
  };
}

function receiptFor(event: Event, booth: TenantEvent, brand: Tenant | undefined) {
  return (
    claimed: Transaction,
    participant: EventParticipant,
    transactions: readonly Transaction[],
    unlocked: Stamp | null,
    alreadyHad: boolean,
    newly: boolean
  ): ClaimOrderResponse => ({
    transaction: withoutClaimToken(claimed),
    participant,
    points_awarded: pointsForSale(event, transactions, claimed),
    event_id: event.id,
    event_name: event.name,
    tenant_event_id: booth.id,
    booth_number: booth.booth_number,
    brand_name: brand?.brand_name ?? 'Booth',
    unlocked_stamp: unlocked,
    already_had_stamp: alreadyHad,
    stamp_min_spend_idr: event.min_stamp_spend_idr,
    hidden_bounty_triggered: claimed.hit_hidden_bounty,
    hidden_bounty_bonus_idr: claimed.hidden_bounty_bonus_idr,
    newly_claimed: newly,
  });
}

// ----------------------------------------------------------------------------
// Revoke
// ----------------------------------------------------------------------------
/**
 * Undo a (sniped) walk-up claim: reverse the visitor's credit and booth stamp
 * and issue a fresh 3-minute claim token. Also re-issues an expired,
 * never-claimed Claim QR.
 */
export function demoRevokeClaim(
  prev: DemoSeedDataset,
  orderId: string,
  actorId: string | null | undefined
): { next: DemoSeedDataset; result: { eventId: string; response: RevokeClaimResponse } } {
  const tx = prev.transactions.find((t) => t.id === orderId);
  if (!tx) throw new ApiHttpError(ORDER_NOT_FOUND_MESSAGE, 404);
  const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
  const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : undefined;
  const event = prev.events.find((e) => e.id === tx.event_id);
  if (!booth || !event) throw new ApiHttpError(ORDER_NOT_FOUND_MESSAGE, 404);

  const actor = actorId ? prev.users.find((u) => u.id === actorId) : undefined;
  const actorIsOrganizer = actor ? isOrganizer(hydrateUser(prev, actor)) : false;
  if (!actorIsOrganizer && brand?.owner_user_id !== actorId) {
    throw new ApiHttpError(NO_ORDER_PERMISSION_MESSAGE, 403);
  }
  if (!tx.claim_token) throw new ApiHttpError(NOT_WALK_UP_MESSAGE, 409);
  if (tx.status === 'voided') throw new ApiHttpError(CLAIM_VOIDED_MESSAGE, 410);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const participant = tx.participant_id
    ? prev.event_participants.find((p) => p.id === tx.participant_id)
    : undefined;
  const uncredited = participant
    ? uncreditClaimant(prev, { tx, event, booth, participant, nowIso })
    : { next: prev, updatedParticipant: null, reversedStampId: null };
  let next = uncredited.next;

  const claimToken = createClaimToken();
  const reissued: Transaction = {
    ...tx,
    participant_id: null,
    claimed_at: null,
    claim_token: claimToken,
    claim_expires_at: new Date(nowMs + CLAIM_TTL_SECONDS * 1000).toISOString(),
    leaderboard_amount_idr: tx.actual_amount_idr,
    multiplier_applied: 1,
    hit_hidden_bounty: false,
    hidden_bounty_bonus_idr: 0,
  };
  const nextTransactions = next.transactions.map((t) => (t.id === tx.id ? reissued : t));
  const updatedBooth = withBoothTotals(booth, nextTransactions, {
    unique_stamps_count: Math.max(0, booth.unique_stamps_count - (uncredited.reversedStampId ? 1 : 0)),
    updated_at: nowIso,
  });
  next = {
    ...next,
    digital_entitlements: demoRevokeForSale(next, tx.id, nowIso),
    transactions: nextTransactions,
    tenant_events: upsertById(next.tenant_events, updatedBooth),
  };
  return {
    next,
    result: {
      eventId: event.id,
      response: {
        transaction: withoutClaimToken(reissued),
        tenant_event: updatedBooth,
        claim_token: claimToken,
        claim_expires_at: reissued.claim_expires_at as string,
        participant: uncredited.updatedParticipant,
        reversed_stamp_id: uncredited.reversedStampId,
      },
    },
  };
}

/** Take back what the claim credited: the pass balances, lifetime spend and maybe the stamp. */
function uncreditClaimant(
  prev: DemoSeedDataset,
  { tx, event, booth, participant, nowIso }: {
    tx: Transaction;
    event: Event;
    booth: TenantEvent;
    participant: EventParticipant;
    nowIso: string;
  }
): { next: DemoSeedDataset; updatedParticipant: EventParticipant; reversedStampId: string | null } {
  const boothStamp = findBoothStamp(prev, { participantId: participant.id, boothId: booth.id });
  const reversal = evaluateVoidReversal({
    transactionToVoid: tx,
    eventMinStampSpendIdr: event.min_stamp_spend_idr,
    participantRemainingTransactions: prev.transactions.filter(
      (t) => t.event_id === event.id && t.participant_id === participant.id
    ),
    participantHasBoothStamp: Boolean(boothStamp),
  });
  const reversedStampId = reversal.shouldReverseBoothStamp && boothStamp ? boothStamp.id : null;
  const updatedParticipant: EventParticipant = {
    ...participant,
    actual_spent_idr: Math.max(0, participant.actual_spent_idr - reversal.deductActualIdr),
    leaderboard_idr: Math.max(0, participant.leaderboard_idr - reversal.deductLeaderboardIdr),
    updated_at: nowIso,
  };
  return {
    next: {
      ...prev,
      event_participants: prev.event_participants.map((p) => (p.id === updatedParticipant.id ? updatedParticipant : p)),
      stamps: reversedStampId ? prev.stamps.filter((s) => s.id !== reversedStampId) : prev.stamps,
      users: adjustLifetimeTotals(prev.users, {
        visitorUserId: participant.user_id,
        amountIdr: reversal.deductActualIdr,
        direction: -1,
      }),
    },
    updatedParticipant,
    reversedStampId,
  };
}
