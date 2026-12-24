/**
 * Demo Mode POS checkout: mirror of backend/app/sales/checkout.py.
 *
 *   replay    the client_tx_id already exists (offline queue retry): return it as it is
 *   walk-up   no visitor QR: book the sale on the booth, hand out a Claim Receipt token
 *   visitor   a scanned pass or User QR: Dual-IDR credit, streak, Hidden Bounty and booth
 *             stamp now; at an open event the sale also creates the visitor's pass
 */
import { calculateDualIdrCheckout, validateAntiFraudAndCooldown } from './ledgerEngine';
import { upsertById } from '../../lib/booths';
import { scoreTransactions, scoringRules } from './scoring';
import { CLAIM_TTL_SECONDS } from './walkUp';
import { ApiHttpError } from '../../services/api/http';
import { createUuid, withoutClaimToken } from '../../services/api/localStore';
import { demoGrantForSale, demoUnlockedBySale } from '../digital/demoEntitlements';
import { isOpenEvent } from '../events/attendance';
import { enrollVisitor, findPassByCode } from '../events/demoAttendance';
import { demoEnabledTicketingConfig, demoVerifyPass } from '../events/demoTicketing';
import { ticketNeededMessage, visitorQrNotRegisteredMessage } from '../events/eventContracts';
import { hasRecentAllowedScan, loadDemoTicketingStore } from '../events/ticketVerification';
import {
  adjustLifetimeTotals,
  createClaimToken,
  demoDeductStock,
  findBoothStamp,
  newBoothStamp,
  priceCheckoutLines,
  toTransactionItems,
  withBoothTotals,
} from './demoSales';
import type { PosCheckoutRequest, PosCheckoutResponse } from './salesContracts';
import type {
  DemoSeedDataset,
  Event,
  EventParticipant,
  Tenant,
  TenantEvent,
  Transaction,
} from '../../types/types';

type CheckoutOutcome = { next: DemoSeedDataset; result: PosCheckoutResponse };

/** One sale against the local dataset. Pure: returns the next dataset and the response. */
export function demoCheckout(prev: DemoSeedDataset, payload: PosCheckoutRequest): CheckoutOutcome {
  const existingTx = prev.transactions.find((tx) => tx.client_tx_id && tx.client_tx_id === payload.client_tx_id);
  if (existingTx) return replaySale(prev, existingTx);

  const event = prev.events.find((e) => e.id === payload.event_id);
  if (!event) throw new Error('Event not found.');
  if (event.status !== 'active') throw new Error('Event is not active.');

  const booth = prev.tenant_events.find(
    (te) => te.id === payload.tenant_event_id && te.event_id === payload.event_id
  );
  if (!booth) throw new Error('Booth not found for this event.');
  const brand = prev.tenants.find((t) => t.id === booth.tenant_id);

  const normalizedQr = (payload.buyer_qr_code ?? '').trim().toUpperCase();
  if (!normalizedQr) return walkUpSale(prev, payload, { event, booth, brand });

  const { next, participant } = visitorPass(prev, event, normalizedQr);
  return visitorSale(next, payload, { event, booth, brand, participant });
}

/** The scanned visitor's pass, created when this sale is their way into an open event. */
function visitorPass(
  prev: DemoSeedDataset,
  event: Event,
  normalizedQr: string
): { next: DemoSeedDataset; participant: EventParticipant } {
  const { pass, user } = findPassByCode(prev, event.id, normalizedQr);
  if (pass) {
    if (!isOpenEvent(event)) recheckTicket(event, pass);
    return { next: prev, participant: pass };
  }
  if (!user) throw new ApiHttpError(visitorQrNotRegisteredMessage(normalizedQr), 404);
  if (!isOpenEvent(event)) throw new ApiHttpError(ticketNeededMessage(event.name), 403);
  return enrollVisitor(prev, event.id, user.id, new Date().toISOString());
}

/**
 * Phase 12: a verified event re-checks the visitor's ticket unless a POS pass
 * scan let them through in the last 10 minutes.
 */
function recheckTicket(event: Event, pass: EventParticipant): void {
  if (demoEnabledTicketingConfig(event.id) && !hasRecentAllowedScan(loadDemoTicketingStore().logs, pass.id)) {
    demoVerifyPass(pass, 'pos_pass_scan', true);
  }
}

/** What this visitor's sale is worth on the leaderboard, given all their sales so far. */
export function pointsForSale(event: Event | undefined, transactions: readonly Transaction[], sale: Transaction): number {
  if (!event || sale.participant_id === null) return 0;
  const own = transactions.filter((tx) => tx.participant_id === sale.participant_id);
  return scoreTransactions(own, scoringRules(event)).get(sale.id) ?? 0;
}

function replaySale(prev: DemoSeedDataset, existingTx: Transaction): CheckoutOutcome {
  const participant = existingTx.participant_id
    ? prev.event_participants.find((p) => p.id === existingTx.participant_id)
    : null;
  const booth = prev.tenant_events.find((te) => te.id === existingTx.tenant_event_id);
  if (!booth || (existingTx.participant_id && !participant)) {
    throw new Error('Participant or booth record not found.');
  }
  const unclaimed = !participant && Boolean(existingTx.claim_token);
  return {
    next: prev,
    result: {
      transaction: withoutClaimToken(existingTx),
      participant: participant ?? null,
      points_awarded: pointsForSale(
        prev.events.find((e) => e.id === existingTx.event_id),
        prev.transactions,
        existingTx
      ),
      tenant_event: booth,
      unlocked_stamp: null,
      hidden_bounty_triggered: existingTx.hit_hidden_bounty,
      hidden_bounty_bonus_idr: existingTx.hidden_bounty_bonus_idr,
      claim_token: unclaimed ? existingTx.claim_token ?? null : null,
      claim_expires_at: unclaimed ? existingTx.claim_expires_at ?? null : null,
      // A replay never deducts again; it only reports current stock.
      stock_items: prev.tenant_items.filter((i) => existingTx.items.some((line) => line.tenant_item_id === i.id)),
      unlocked_albums: demoUnlockedBySale(prev, existingTx.id),
    },
  };
}

interface SaleContext {
  event: Event;
  booth: TenantEvent;
  brand: Tenant | undefined;
}

/** A sale without a visitor: booked on the booth now, credited to a visitor on claim. */
function walkUpSale(prev: DemoSeedDataset, payload: PosCheckoutRequest, { event, booth, brand }: SaleContext): CheckoutOutcome {
  const priced = priceCheckoutLines(payload.items ?? [], prev.tenant_items, booth.tenant_id, payload.actual_amount_idr);
  const stock = demoDeductStock(prev.tenant_items, priced.lines);
  const nowMs = Date.now();
  const fraud = validateAntiFraudAndCooldown({
    participantId: '',
    tenantEventId: booth.id,
    actualAmountIdr: priced.totalIdr,
    recentParticipantTransactions: [],
    recentTenantTransactions: prev.transactions.filter(
      (tx) => tx.event_id === event.id && tx.tenant_event_id === booth.id
    ),
    now: nowMs,
    options: { cooldownSeconds: 0 },
  });
  const nowIso = new Date(nowMs).toISOString();
  const txId = createUuid();
  const claimToken = createClaimToken();
  const claimExpiresAt = new Date(nowMs + CLAIM_TTL_SECONDS * 1000).toISOString();
  const walkUpTx: Transaction = {
    id: txId,
    client_tx_id: payload.client_tx_id,
    event_id: event.id,
    participant_id: null,
    tenant_event_id: booth.id,
    actual_amount_idr: priced.totalIdr,
    leaderboard_amount_idr: priced.totalIdr,
    multiplier_applied: 1,
    hit_hidden_bounty: false,
    hidden_bounty_bonus_idr: 0,
    status: 'completed',
    is_flagged: fraud.isFlagged,
    flag_reason: fraud.flagDescription,
    items: toTransactionItems(txId, priced.lines, nowIso),
    voided_at: null,
    voided_by_user_id: null,
    claim_token: claimToken,
    claim_expires_at: claimExpiresAt,
    claimed_at: null,
    created_at: nowIso,
  };
  const nextTransactions = [walkUpTx, ...prev.transactions];
  const updatedBooth = withBoothTotals(booth, nextTransactions, {
    event_sales_idr: booth.event_sales_idr + priced.totalIdr,
    updated_at: nowIso,
  });
  return {
    next: {
      ...prev,
      transactions: nextTransactions,
      tenant_events: upsertById(prev.tenant_events, updatedBooth),
      tenant_items: stock.menu,
      users: adjustLifetimeTotals(prev.users, {
        sellerUserId: brand?.owner_user_id,
        amountIdr: priced.totalIdr,
        direction: 1,
      }),
    },
    result: {
      transaction: withoutClaimToken(walkUpTx),
      participant: null,
      points_awarded: 0,
      tenant_event: updatedBooth,
      unlocked_stamp: null,
      hidden_bounty_triggered: false,
      hidden_bounty_bonus_idr: 0,
      claim_token: claimToken,
      claim_expires_at: claimExpiresAt,
      stock_items: stock.touched,
      // Photo packs unlock when the visitor claims the receipt.
      unlocked_albums: [],
    },
  };
}

function visitorSale(
  prev: DemoSeedDataset,
  payload: PosCheckoutRequest,
  { event, booth, brand, participant }: SaleContext & { participant: EventParticipant }
): CheckoutOutcome {
  // Same server-side pricing as POST /api/pos/checkout: menu prices, not client totals.
  const priced = priceCheckoutLines(payload.items ?? [], prev.tenant_items, booth.tenant_id, payload.actual_amount_idr);
  const calc = calculateDualIdrCheckout({
    actualAmountIdr: priced.totalIdr,
    event,
    participant,
    booth,
    recentParticipantTransactions: prev.transactions.filter(
      (tx) => tx.event_id === event.id && tx.participant_id === participant.id
    ),
    recentTenantTransactions: prev.transactions.filter(
      (tx) => tx.event_id === event.id && tx.tenant_event_id === booth.id
    ),
    existingBoothStamp: Boolean(
      findBoothStamp(prev, { eventId: event.id, participantId: participant.id, boothId: booth.id })
    ),
    now: Date.now(),
  });
  if (!calc.allowed) {
    throw new Error(`COOLDOWN_ACTIVE: ${calc.blockReason ?? 'Wait 180s.'}`);
  }

  // Phase 13: all-or-nothing stock deduction (409 names the short item).
  const stock = demoDeductStock(prev.tenant_items, priced.lines);

  const nowIso = new Date().toISOString();
  const txId = createUuid();
  const newTx: Transaction = {
    id: txId,
    client_tx_id: payload.client_tx_id,
    event_id: event.id,
    participant_id: participant.id,
    tenant_event_id: booth.id,
    actual_amount_idr: calc.actualAmountIdr,
    leaderboard_amount_idr: calc.leaderboardAmountIdr,
    multiplier_applied: calc.multiplierApplied,
    hit_hidden_bounty: calc.hiddenBounty.triggered,
    hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
    status: 'completed',
    is_flagged: calc.cooldown.isFlagged,
    flag_reason: calc.cooldown.flagDescription,
    items: toTransactionItems(txId, priced.lines, nowIso),
    voided_at: null,
    voided_by_user_id: null,
    created_at: nowIso,
  };
  const updatedParticipant: EventParticipant = {
    ...participant,
    actual_spent_idr: calc.newParticipantActualSpentIdr,
    leaderboard_idr: calc.newParticipantLeaderboardIdr,
    streak_expires_at: calc.newStreakExpiresAt,
    updated_at: nowIso,
  };
  const nextTransactions = [newTx, ...prev.transactions];
  const updatedBooth = withBoothTotals(booth, nextTransactions, {
    event_sales_idr: booth.event_sales_idr + calc.actualAmountIdr,
    unique_stamps_count: booth.unique_stamps_count + (calc.shouldUnlockBoothStamp ? 1 : 0),
    updated_at: nowIso,
  });
  const unlockedStamp = calc.shouldUnlockBoothStamp
    ? newBoothStamp(event.id, participant.id, booth.id, nowIso)
    : null;

  const packs = demoGrantForSale(prev, newTx, participant.user_id, nowIso);

  return {
    next: {
      ...prev,
      digital_entitlements: packs.entitlements,
      transactions: nextTransactions,
      event_participants: prev.event_participants.map((p) => (p.id === participant.id ? updatedParticipant : p)),
      tenant_events: upsertById(prev.tenant_events, updatedBooth),
      tenant_items: stock.menu,
      stamps: unlockedStamp ? [...prev.stamps, unlockedStamp] : prev.stamps,
      users: adjustLifetimeTotals(prev.users, {
        visitorUserId: participant.user_id,
        sellerUserId: brand?.owner_user_id,
        amountIdr: calc.actualAmountIdr,
        direction: 1,
      }),
    },
    result: {
      transaction: newTx,
      participant: updatedParticipant,
      points_awarded: pointsForSale(event, nextTransactions, newTx),
      tenant_event: updatedBooth,
      unlocked_stamp: unlockedStamp,
      hidden_bounty_triggered: calc.hiddenBounty.triggered,
      hidden_bounty_bonus_idr: calc.hiddenBounty.bonusIdr,
      stock_items: stock.touched,
      unlocked_albums: packs.unlocked,
    },
  };
}
