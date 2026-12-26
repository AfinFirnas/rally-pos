/**
 * Demo Mode POS void: mirror of backend/app/sales/void.py.
 *
 * Booth owners always need the Organizer Admin PIN, organizers only when they
 * type one; 5 wrong PINs in 60 s lock the caller out (429).
 */
import { evaluateVoidReversal, stampKeepMinimum } from './ledgerEngine';
import { upsertById } from '../../lib/booths';
import { restoreStock } from './itemStock';
import {
  demoVoidPinLimiter,
  INVALID_VOID_PIN_MESSAGE,
  voidPinLockedMessage,
  voidPinMatches,
} from './voidPinGuard';
import { demoRevokeForSale } from '../digital/demoEntitlements';
import { demoCashierLock } from '../cashier/demoCashier';
import { isOrganizer } from '../identity/roles';
import { ApiHttpError } from '../../services/api/http';
import { hydrateUser, withoutClaimToken } from '../../services/api/localStore';
import { adjustLifetimeTotals, findBoothStamp, withBoothTotals } from './demoSales';
import type { PosReverseRequest, PosReverseResponse } from './salesContracts';
import type { DemoSeedDataset, Event, EventParticipant, Transaction } from '../../types/types';

/** Void one sale against the local dataset. Pure apart from the PIN lockout counter. */
export function demoReverseSale(
  prev: DemoSeedDataset,
  payload: PosReverseRequest,
  currentUserId: string | null | undefined
): { next: DemoSeedDataset; result: PosReverseResponse } {
  const tx = prev.transactions.find((t) => t.id === payload.transaction_id);
  if (!tx) throw new Error('Transaction not found.');

  const event = prev.events.find((e) => e.id === tx.event_id);
  if (!event) throw new Error('Event not found.');
  checkVoidPin(prev, event, payload.admin_void_pin, currentUserId);

  // An unclaimed walk-up sale has no visitor: only booth totals move.
  const participant = tx.participant_id
    ? prev.event_participants.find((p) => p.id === tx.participant_id) ?? null
    : null;
  const booth = prev.tenant_events.find((te) => te.id === tx.tenant_event_id);
  if (!booth || (tx.participant_id && !participant)) {
    throw new Error('Participant or booth record not found.');
  }
  const brand = prev.tenants.find((t) => t.id === booth.tenant_id);

  const boothStamp = participant
    ? findBoothStamp(prev, { eventId: tx.event_id, participantId: tx.participant_id, boothId: tx.tenant_event_id })
    : undefined;
  const participantTransactions = participant
    ? prev.transactions.filter((item) => item.event_id === tx.event_id && item.participant_id === tx.participant_id)
    : [];
  const reversal = evaluateVoidReversal({
    transactionToVoid: tx,
    eventMinStampSpendIdr: stampKeepMinimum(event.min_stamp_spend_idr, boothStamp, participantTransactions),
    participantRemainingTransactions: participantTransactions,
    participantHasBoothStamp: Boolean(boothStamp),
  });
  if (!reversal.valid) {
    throw new Error(reversal.errorReason ?? 'Cannot void transaction.');
  }

  // Voids only flip status; the receipt line items stay untouched.
  const nowIso = new Date().toISOString();
  const voidedTx: Transaction = {
    ...tx,
    status: 'voided',
    is_flagged: false,
    voided_at: nowIso,
    voided_by_user_id: currentUserId ?? null,
  };
  const updatedParticipant: EventParticipant | null = participant
    ? {
        ...participant,
        actual_spent_idr: Math.max(0, participant.actual_spent_idr - reversal.deductActualIdr),
        leaderboard_idr: Math.max(0, participant.leaderboard_idr - reversal.deductLeaderboardIdr),
        updated_at: nowIso,
      }
    : null;
  const nextTransactions = prev.transactions.map((item) => (item.id === tx.id ? voidedTx : item));
  const updatedBooth = withBoothTotals(booth, nextTransactions, {
    event_sales_idr: Math.max(0, booth.event_sales_idr - reversal.deductActualIdr),
    unique_stamps_count: Math.max(0, booth.unique_stamps_count - (reversal.shouldReverseBoothStamp ? 1 : 0)),
    updated_at: nowIso,
  });
  const reversedStampId = reversal.shouldReverseBoothStamp && boothStamp ? boothStamp.id : null;
  // Phase 13: sold units go back on the shelf (tracked items only).
  const restored = restoreStock(prev.tenant_items, tx.items);

  return {
    next: {
      ...prev,
      digital_entitlements: demoRevokeForSale(prev, tx.id, nowIso),
      transactions: nextTransactions,
      event_participants: updatedParticipant
        ? prev.event_participants.map((p) => (p.id === updatedParticipant.id ? updatedParticipant : p))
        : prev.event_participants,
      tenant_events: upsertById(prev.tenant_events, updatedBooth),
      tenant_items: restored.menu,
      stamps: reversedStampId ? prev.stamps.filter((s) => s.id !== reversedStampId) : prev.stamps,
      users: adjustLifetimeTotals(prev.users, {
        visitorUserId: participant?.user_id,
        sellerUserId: brand?.owner_user_id,
        amountIdr: reversal.deductActualIdr,
        direction: -1,
      }),
    },
    result: {
      transaction: withoutClaimToken(voidedTx),
      participant: updatedParticipant,
      tenant_event: updatedBooth,
      reversed_stamp_id: reversedStampId,
      deduct_actual_idr: reversal.deductActualIdr,
      deduct_leaderboard_idr: reversal.deductLeaderboardIdr,
      stock_items: restored.touched,
    },
  };
}

function checkVoidPin(
  prev: DemoSeedDataset,
  event: Event,
  adminVoidPin: string | undefined,
  currentUserId: string | null | undefined
): void {
  const currentUser = currentUserId ? prev.users.find((u) => u.id === currentUserId) : null;
  const providedPin = adminVoidPin?.trim() ?? '';
  const actorIsOrganizer = currentUser ? isOrganizer(hydrateUser(prev, currentUser)) : false;
  // A booth helper in Cashier Mode always needs the PIN, whoever locked the device.
  if (providedPin === '' && actorIsOrganizer && !demoCashierLock()) return;

  const limiterKey = currentUserId ?? 'anonymous';
  const retryAfter = demoVoidPinLimiter.retryAfterSeconds(limiterKey);
  if (retryAfter !== null) {
    throw new ApiHttpError(voidPinLockedMessage(retryAfter), 429);
  }
  if (!voidPinMatches(providedPin, event.admin_void_pin)) {
    demoVoidPinLimiter.recordFailure(limiterKey);
    throw new ApiHttpError(INVALID_VOID_PIN_MESSAGE, 403);
  }
  demoVoidPinLimiter.reset(limiterKey);
}
