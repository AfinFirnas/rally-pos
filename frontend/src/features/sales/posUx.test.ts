import test from 'node:test';
import assert from 'node:assert/strict';
import { withBounties } from '../../testing/bountiesOn';
import type { TicketUid, Transaction, TransactionItem } from '../../types/types';
import {
  addCatalogItem,
  addCustomAmount,
  addToKeypadDraft,
  appendKeypadDigits,
  backspaceKeypad,
  cartLineKey,
  cartTotalIdr,
  changeLineQuantity,
  checkoutConfirmationStep,
  computeChange,
  cashPresets,
  describeFlagReasons,
  HIGH_VALUE_CONFIRM_IDR,
  POS_MAX_AMOUNT_IDR,
  requiresHighValueConfirmation,
  toCheckoutItems,
  type CartLine,
} from './posCart';
import {
  computeBoothAnalytics,
  formatEventClock,
  hourInTimeZone,
} from './boothAnalytics';
import { listDemoTickets, shouldShowDemoTickets } from '../../lib/demoTickets';

// ---------------------------------------------------------------------------
// POS keypad / cart decoupling
// ---------------------------------------------------------------------------

const artbook = { id: 'item-artbook', item_name: 'Artbook', price_idr: 50_000 };
const sticker = { id: 'item-sticker', item_name: 'Sticker', price_idr: 15_000 };

test('keypad digits edit only the draft, never the cart total', () => {
  let cart: CartLine[] = [];
  cart = addCatalogItem(cart, artbook);
  cart = addCatalogItem(cart, artbook);
  cart = addCatalogItem(cart, sticker);
  assert.equal(cartTotalIdr(cart), 115_000);

  // The floor bug: pressing 0 / 000 after tapping items multiplied the charge.
  let draft = 0;
  draft = appendKeypadDigits(draft, '0');
  draft = appendKeypadDigits(draft, '000');
  assert.equal(draft, 0);
  assert.equal(cartTotalIdr(cart), 115_000);

  draft = appendKeypadDigits(draft, '25');
  draft = appendKeypadDigits(draft, '000');
  assert.equal(draft, 25_000);
  assert.equal(cartTotalIdr(cart), 115_000, 'draft is not charged until added');

  cart = addCustomAmount(cart, draft);
  assert.equal(cartTotalIdr(cart), 140_000);
  assert.deepEqual(
    toCheckoutItems(cart).map((l) => [l.item_name, l.unit_price_idr, l.quantity]),
    [
      ['Artbook', 50_000, 2],
      ['Sticker', 15_000, 1],
      ['Custom Amount', 25_000, 1],
    ]
  );
  // Checkout lines always add up to exactly what is charged.
  assert.equal(cartTotalIdr(toCheckoutItems(cart)), 140_000);
});

test('keypad helpers clamp, reject junk and support backspace', () => {
  assert.equal(appendKeypadDigits(12, 'x'), 12);
  assert.equal(appendKeypadDigits(999_999_99, '9'), 999_999_999);
  assert.equal(appendKeypadDigits(999_999_999, '0'), 999_999_999);
  assert.equal(backspaceKeypad(12_345), 1_234);
  assert.equal(backspaceKeypad(0), 0);
  assert.equal(addToKeypadDraft(10_000, 50_000), 60_000);
  assert.equal(addToKeypadDraft(POS_MAX_AMOUNT_IDR - 1, 50_000), POS_MAX_AMOUNT_IDR);
});

test('cart steppers add, merge, decrement and remove lines', () => {
  let cart = addCustomAmount(addCustomAmount([], 20_000), 20_000);
  assert.equal(cart.length, 1);
  assert.equal(cart[0].quantity, 2);
  assert.deepEqual(addCustomAmount(cart, 0), cart, 'zero draft adds nothing');
  assert.deepEqual(addCustomAmount(cart, -5), cart, 'negative draft adds nothing');

  cart = addCatalogItem(cart, sticker);
  const stickerKey = cartLineKey(cart[1]);
  cart = changeLineQuantity(cart, stickerKey, +1);
  assert.equal(cart[1].quantity, 2);
  cart = changeLineQuantity(cart, stickerKey, -1);
  cart = changeLineQuantity(cart, stickerKey, -1);
  assert.equal(cart.length, 1, 'quantity 0 removes the line');
  assert.equal(cartTotalIdr(cart), 40_000);
});

test('cart refuses to exceed the per-charge ceiling', () => {
  const big = { id: 'big', item_name: 'Statue', price_idr: 600_000_000 };
  const cart = addCatalogItem([], big);
  assert.equal(addCatalogItem(cart, big).length, 1);
  assert.equal(cartTotalIdr(addCatalogItem(cart, big)), 600_000_000);
  assert.equal(cartTotalIdr(addCustomAmount(cart, 500_000_000)), 600_000_000);
});

test('high-value charges require confirmation at Rp 2.000.000', () => {
  assert.equal(HIGH_VALUE_CONFIRM_IDR, 2_000_000);
  assert.equal(requiresHighValueConfirmation(1_999_999), false);
  assert.equal(requiresHighValueConfirmation(2_000_000), true);
});

test('cash tender helper computes kembalian and shortfall', () => {
  assert.deepEqual(computeChange(65_000, 100_000), { changeIdr: 35_000, shortIdr: 0 });
  assert.deepEqual(computeChange(65_000, 65_000), { changeIdr: 0, shortIdr: 0 });
  assert.deepEqual(computeChange(65_000, 50_000), { changeIdr: 0, shortIdr: 15_000 });
  assert.deepEqual(
    cashPresets(65_000).map((p) => [p.label, p.amountIdr]),
    [
      ['Uang Pas', 65_000],
      ['Rp 70.000', 70_000],
      ['Rp 80.000', 80_000],
      ['Rp 100.000', 100_000],
    ]
  );
});

test('cash presets round up to real bills above the total', () => {
  const amounts = (total: number) => cashPresets(total).map((p) => p.amountIdr);
  assert.deepEqual(amounts(275_000), [275_000, 280_000, 300_000, 350_000]);
  assert.deepEqual(amounts(15_000), [15_000, 20_000, 50_000, 100_000]);
  assert.deepEqual(amounts(98_000), [98_000, 100_000, 150_000, 200_000]);
  assert.deepEqual(amounts(100_000), [100_000, 150_000, 200_000]);
  assert.deepEqual(cashPresets(0), []);
  // Never a dead preset: every round-up covers the total.
  for (const total of [1_000, 37_500, 249_000, 1_999_000]) {
    assert.ok(cashPresets(total).every((p) => p.amountIdr >= total));
  }
});

test('QRIS always waits for payment; cash only confirms high-value sales', () => {
  assert.equal(checkoutConfirmationStep('qris', 25_000), 'qris');
  assert.equal(checkoutConfirmationStep('qris', 5_000_000), 'qris');
  assert.equal(checkoutConfirmationStep('cash', 25_000), null);
  assert.equal(checkoutConfirmationStep('cash', 2_000_000), 'high_value');
});

test('anomaly preview names the actual trigger', () => {
  assert.deepEqual(describeFlagReasons(['HIGH_VALUE_TRANSACTION']), ['High value ≥ Rp 10.000.000']);
  const burst = describeFlagReasons(['RAPID_FIRE_SCAN_BURST']);
  assert.equal(burst.length, 1);
  assert.match(burst[0], /Rapid-fire/);
  assert.deepEqual(describeFlagReasons([]), []);
});

// ---------------------------------------------------------------------------
// Booth analytics: hourly bucketing, voids, top items
// ---------------------------------------------------------------------------

let n = 0;
function tx(
  createdAt: string,
  amount: number,
  lines: Array<[string | null, string, number, number]>,
  overrides: Partial<Transaction> = {}
): Transaction {
  const id = `tx-${++n}`;
  const items: TransactionItem[] = lines.map(([itemId, name, unit, qty], i) => ({
    id: `${id}-l${i}`,
    transaction_id: id,
    tenant_item_id: itemId,
    item_name_snapshot: name,
    unit_price_idr: unit,
    quantity: qty,
    subtotal_idr: unit * qty,
    created_at: createdAt,
  }));
  return {
    id,
    client_tx_id: null,
    event_id: 'ev',
    participant_id: overrides.participant_id ?? `p-${n}`,
    tenant_event_id: 'booth',
    actual_amount_idr: amount,
    leaderboard_amount_idr: amount,
    multiplier_applied: 1,
    hit_hidden_bounty: false,
    hidden_bounty_bonus_idr: 0,
    status: 'completed',
    is_flagged: false,
    flag_reason: null,
    items,
    voided_at: null,
    voided_by_user_id: null,
    created_at: createdAt,
    ...overrides,
  };
}

test('hours are bucketed in WIB regardless of the browser time zone', () => {
  // 03:30Z is 10:30 WIB (UTC+7) but 12:30 in UTC+9 - the 2-hour floor mismatch.
  assert.equal(hourInTimeZone('2025-05-17T03:30:00.000Z'), 10);
  assert.equal(hourInTimeZone('2025-05-17T03:30:00.000Z', 'Asia/Tokyo'), 12);
  assert.equal(hourInTimeZone('2025-05-17T17:15:00.000Z'), 0, 'wraps past midnight');
  assert.equal(formatEventClock('2025-05-17T03:05:00.000Z'), '10:05');
});

test('analytics agree: voids excluded from KPIs, chart, peak hour and top items', () => {
  const txs = [
    tx('2025-05-17T03:10:00Z', 100_000, [['art', 'Artbook', 50_000, 2]], { participant_id: 'a' }),
    tx('2025-05-17T03:40:00Z', 50_000, [['art', 'Artbook', 50_000, 1]], { participant_id: 'a' }),
    tx('2025-05-17T05:20:00Z', 30_000, [['stk', 'Sticker', 15_000, 2]], { participant_id: 'b' }),
    // Three voided sales at 05:xx WIB+... must not make 12:00 the peak hour.
    ...[0, 1, 2].map((i) =>
      tx(`2025-05-17T05:0${i}:00Z`, 900_000, [['stk', 'Sticker', 15_000, 60]], {
        status: 'voided',
      })
    ),
    tx('2025-05-17T03:50:00Z', 20_000, [[null, 'Custom Amount', 20_000, 1]], { participant_id: 'c' }),
    // Different booth: ignored.
    tx('2025-05-17T03:00:00Z', 999_000, [['x', 'Other', 999_000, 1]], { tenant_event_id: 'other' }),
  ];

  const a = computeBoothAnalytics(txs, { eventId: 'ev', tenantEventId: 'booth' });
  assert.equal(a.totalOrders, 4);
  assert.equal(a.voidedCount, 3);
  assert.equal(a.totalSalesIdr, 200_000);
  assert.equal(a.totalBuyers, 3);
  assert.equal(a.repeatBuyers, 1);

  // 10:00 .. 12:00 WIB, zero-filled 11:00 so bars line up with their labels.
  assert.deepEqual(
    a.hourlySeries.map((b) => [b.hourLabel, b.orders, b.salesIdr]),
    [
      ['10:00', 3, 170_000],
      ['11:00', 0, 0],
      ['12:00', 1, 30_000],
    ]
  );
  assert.equal(a.peakHour?.hourLabel, '10:00');
  assert.equal(a.peakHour?.orders, 3);
  assert.equal(
    a.hourlySeries.reduce((sum, b) => sum + b.orders, 0),
    a.totalOrders,
    'chart orders == KPI Total Orders'
  );

  assert.deepEqual(
    a.topItems.map((i) => [i.name, i.quantity, i.revenueIdr, i.orders, i.isCustom]),
    [
      ['Artbook', 3, 150_000, 2, false],
      ['Sticker', 2, 30_000, 1, false],
      ['Custom Amount', 1, 20_000, 1, true],
    ]
  );
  assert.equal(a.topItems[0].revenueSharePct, 75);
});

test('analytics for a booth without sales are empty, not broken', () => {
  const a = computeBoothAnalytics([], { eventId: 'ev', tenantEventId: 'booth' });
  assert.equal(a.totalOrders, 0);
  assert.deepEqual(a.hourlySeries, []);
  assert.equal(a.peakHour, null);
  assert.deepEqual(a.topItems, []);
});

// ---------------------------------------------------------------------------
// Demo ticket quick-fill
// ---------------------------------------------------------------------------

function ticket(code: string, eventId: string, role: 'buyer' | 'merchant', claimedBy: string | null): TicketUid {
  return {
    id: code,
    event_id: eventId,
    uid_code: code,
    role_type: role,
    claimed_by_user_id: claimedBy,
    claimed_at: claimedBy ? '2025-05-17T00:00:00Z' : null,
    created_at: '2025-05-17T00:00:00Z',
  };
}

test('demo pills only offer real demo codes of the selected event', () => {
  const tickets = [
    ticket('TKT-DEMO-BYR', 'ev-1', 'buyer', null),
    ticket('TKT-DEMO-SLR', 'ev-1', 'merchant', 'someone-else'),
    ticket('TKT-AB12-BYR', 'ev-1', 'buyer', null),
    ticket('TKT-DEMO-BYR2', 'ev-2', 'buyer', null),
  ];
  const ev1 = listDemoTickets(tickets, 'ev-1', 'me');
  assert.deepEqual(
    ev1.map((o) => [o.code, o.status]),
    [
      ['TKT-DEMO-BYR', 'available'],
      ['TKT-DEMO-SLR', 'claimed'],
    ]
  );
  assert.deepEqual(listDemoTickets(tickets, 'ev-1', 'me', 'merchant').map((o) => o.code), ['TKT-DEMO-SLR']);
  assert.deepEqual(listDemoTickets(tickets, null, 'me'), []);
  assert.equal(listDemoTickets(tickets, 'ev-1', 'someone-else')[1].status, 'yours');

  // Live mode: only show while something is claimable; Demo Mode: always.
  assert.equal(shouldShowDemoTickets(ev1, false), true);
  const allClaimed = listDemoTickets(tickets, 'ev-1', 'me', 'merchant');
  assert.equal(shouldShowDemoTickets(allClaimed, false), false);
  assert.equal(shouldShowDemoTickets(allClaimed, true), true);
  assert.equal(shouldShowDemoTickets([], true), false);
});

// ---------------------------------------------------------------------------
// Organizer booths are never bounty targets (Demo Mode mirrors the backend)
// ---------------------------------------------------------------------------

test('Demo Mode excludes organizer-owned booths from bounties', () => withBounties(async () => {
  const { apiClient } = await import('../../services/apiClient');
  const { EVENT_IDS } = await import('../../db/seed');
  apiClient.resetLocalState();
  const organizer = await apiClient.loginDemo('admin');
  const joined = await apiClient.checkInEvent(
    EVENT_IDS.ACTIVE_COMIFURO,
    { uid_code: 'TKT-DEMO-SLR' },
    organizer.user.id
  );
  const hqBooth = joined.tenant_event!.id;
  assert.equal(joined.tenant?.brand_name, 'Event HQ Organizer');

  const rotated = await apiClient.rotateHiddenBounties(EVENT_IDS.ACTIVE_COMIFURO, 20);
  const hq = rotated.tenant_events.find((te) => te.id === hqBooth);
  assert.equal(hq?.is_hidden_bounty, false);
  assert.ok(rotated.tenant_events.filter((te) => te.id !== hqBooth).every((te) => te.is_hidden_bounty));

  await assert.rejects(apiClient.toggleHiddenBounty(hqBooth, true), /Organizer booths/);
  await assert.rejects(
    apiClient.activateColdBounty(EVENT_IDS.ACTIVE_COMIFURO, { tenant_event_ids: [hqBooth], multiplier: 1.5 }),
    /No matching booths/
  );
}));

test('QRIS image accepts only https links or inline images', async () => {
  const { isAcceptableQrisImage, loadQrisImage, saveQrisImage } = await import('../../lib/qrisImage');
  assert.equal(isAcceptableQrisImage('https://example.com/qris.png'), true);
  assert.equal(isAcceptableQrisImage('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(isAcceptableQrisImage('javascript:alert(1)'), false);
  assert.equal(isAcceptableQrisImage('data:text/html;base64,PHNjcmlwdD4='), false);
  // No storage (node / private mode): the POS just shows no image.
  assert.equal(loadQrisImage('brand-1'), null);
  assert.equal(saveQrisImage('brand-1', 'https://example.com/q.png'), false);
});
