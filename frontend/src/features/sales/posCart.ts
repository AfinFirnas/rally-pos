// ============================================================================
// POS KERANJANG (CART) MATH
//
// The cart is the only source of the charge amount. The numeric keypad edits a
// separate draft that joins the cart only through addCustomAmount(), so a stray
// keypad tap can never re-scale items already in the cart.
// ============================================================================

import type { CheckoutItemInput, FraudFlagCode, TenantItem } from '../../types/types';
import {
  CUSTOM_AMOUNT_ITEM_NAME,
  DEFAULT_CROSS_BOOTH_TELEPORT_SECONDS,
  DEFAULT_HIGH_VALUE_ANOMALY_IDR,
  DEFAULT_MERCHANT_BURST_WINDOW_SECONDS,
  DEFAULT_RAPID_FIRE_WINDOW_SECONDS,
  cartTotalIdr,
  formatIdr,
} from './ledgerEngine';
import { stockCap } from './itemStock';

/** Same per-line ceiling the backend enforces (unit_price_idr <= 999.999.999). */
export const POS_MAX_AMOUNT_IDR = 999_999_999;
/** Same per-line ceiling the backend enforces (quantity <= 999). */
export const POS_MAX_LINE_QUANTITY = 999;
/** Charges at or above this amount need an explicit cashier confirmation. */
export const HIGH_VALUE_CONFIRM_IDR = 2_000_000;

export type CartLine = CheckoutItemInput;

/** Stable identity of a cart line: menu item id, or the price of a custom amount. */
export function cartLineKey(line: CartLine): string {
  return line.tenant_item_id ?? `custom:${line.unit_price_idr}`;
}

export { cartTotalIdr };

// ---------------------------------------------------------------------------
// Keypad draft (never touches the cart)
// ---------------------------------------------------------------------------

export function appendKeypadDigits(draftIdr: number, digits: string): number {
  if (!/^\d+$/.test(digits)) return draftIdr;
  const next = Number.parseInt(`${draftIdr === 0 ? '' : draftIdr}${digits}`, 10);
  if (!Number.isSafeInteger(next) || next > POS_MAX_AMOUNT_IDR) return draftIdr;
  return next;
}

export function backspaceKeypad(draftIdr: number): number {
  return Math.floor(Math.max(0, draftIdr) / 10);
}

export function addToKeypadDraft(draftIdr: number, deltaIdr: number): number {
  return Math.min(POS_MAX_AMOUNT_IDR, Math.max(0, draftIdr) + Math.max(0, deltaIdr));
}

// ---------------------------------------------------------------------------
// Cart edits (pure; return the same array when nothing changes)
// ---------------------------------------------------------------------------

function fitsCeiling(cart: readonly CartLine[], addedIdr: number): boolean {
  return cartTotalIdr(cart) + addedIdr <= POS_MAX_AMOUNT_IDR;
}

/**
 * Adds one unit of a menu item. Phase 13: a tracked item (stock_qty set) never
 * goes past its remaining stock, and a Sold Out item (0) is not added at all.
 */
export function addCatalogItem(
  cart: readonly CartLine[],
  item: Pick<TenantItem, 'id' | 'item_name' | 'price_idr'> & Partial<Pick<TenantItem, 'stock_qty'>>
): CartLine[] {
  if (item.price_idr <= 0 || !fitsCeiling(cart, item.price_idr)) return [...cart];
  const cap = stockCap(item);
  const existing = cart.find((line) => line.tenant_item_id === item.id);
  if ((existing?.quantity ?? 0) >= cap) return [...cart];
  if (existing) {
    if (existing.quantity >= POS_MAX_LINE_QUANTITY) return [...cart];
    return cart.map((line) =>
      line === existing ? { ...line, quantity: line.quantity + 1 } : line
    );
  }
  return [
    ...cart,
    { tenant_item_id: item.id, item_name: item.item_name, unit_price_idr: item.price_idr, quantity: 1 },
  ];
}

/** Adds the keypad draft as an ad-hoc "Custom Amount" line (same price merges). */
export function addCustomAmount(cart: readonly CartLine[], amountIdr: number): CartLine[] {
  if (!Number.isSafeInteger(amountIdr) || amountIdr <= 0 || !fitsCeiling(cart, amountIdr)) {
    return [...cart];
  }
  const key = `custom:${amountIdr}`;
  const existing = cart.find((line) => cartLineKey(line) === key);
  if (existing) {
    if (existing.quantity >= POS_MAX_LINE_QUANTITY) return [...cart];
    return cart.map((line) =>
      line === existing ? { ...line, quantity: line.quantity + 1 } : line
    );
  }
  return [
    ...cart,
    { tenant_item_id: null, item_name: CUSTOM_AMOUNT_ITEM_NAME, unit_price_idr: amountIdr, quantity: 1 },
  ];
}

/**
 * +1 / -1 stepper. A line that reaches 0 is removed. Phase 13: `maxQty` (the
 * item's remaining stock) blocks + past the cap; - always works.
 */
export function changeLineQuantity(
  cart: readonly CartLine[],
  key: string,
  delta: number,
  maxQty: number = Number.POSITIVE_INFINITY
): CartLine[] {
  const target = cart.find((line) => cartLineKey(line) === key);
  if (!target || delta === 0) return [...cart];
  const nextQty = target.quantity + Math.trunc(delta);
  if (nextQty > POS_MAX_LINE_QUANTITY) return [...cart];
  if (delta > 0 && nextQty > maxQty) return [...cart];
  if (delta > 0 && !fitsCeiling(cart, target.unit_price_idr * delta)) return [...cart];
  if (nextQty <= 0) return cart.filter((line) => line !== target);
  return cart.map((line) => (line === target ? { ...line, quantity: nextQty } : line));
}

export function removeLine(cart: readonly CartLine[], key: string): CartLine[] {
  return cart.filter((line) => cartLineKey(line) !== key);
}

/** Checkout payload lines: exactly the cart, so subtotals always equal the charge. */
export function toCheckoutItems(cart: readonly CartLine[]): CheckoutItemInput[] {
  return cart
    .filter((line) => line.quantity > 0)
    .map((line) => ({ ...line, item_name: line.item_name.trim() || 'Item' }));
}

export function requiresHighValueConfirmation(totalIdr: number): boolean {
  return totalIdr >= HIGH_VALUE_CONFIRM_IDR;
}

// ---------------------------------------------------------------------------
// Tender helper (UI only; nothing is sent to the API)
// ---------------------------------------------------------------------------

export type TenderMethod = 'qris' | 'cash';

export interface CashPreset {
  label: string;
  amountIdr: number;
}

/** Rupiah note sizes a buyer typically rounds up to. */
const ROUND_UP_STEPS_IDR = [5_000, 10_000, 20_000, 50_000, 100_000] as const;

/**
 * "Uang Pas" plus the next three sensible round-up amounts above the total,
 * e.g. Rp 275.000 -> Uang Pas, Rp 280.000, Rp 300.000, Rp 350.000.
 */
export function cashPresets(totalIdr: number, count = 3): CashPreset[] {
  if (!Number.isSafeInteger(totalIdr) || totalIdr <= 0) return [];
  const ceilTo = (step: number) => Math.ceil(totalIdr / step) * step;
  const candidates = new Set<number>();
  for (const step of ROUND_UP_STEPS_IDR) candidates.add(ceilTo(step));
  // One more note on top, for buyers paying with a bigger bill.
  candidates.add(ceilTo(50_000) + 50_000);
  candidates.add(ceilTo(100_000) + 100_000);
  const roundUps = [...candidates]
    .filter((amount) => amount > totalIdr)
    .sort((a, b) => a - b)
    .slice(0, count);
  return [
    { label: 'Uang Pas', amountIdr: totalIdr },
    ...roundUps.map((amountIdr) => ({ label: formatIdr(amountIdr), amountIdr })),
  ];
}

/**
 * Which confirmation step a charge needs before it is committed:
 * QRIS always waits for the cashier to see the payment land; cash only for
 * high-value sales (>= HIGH_VALUE_CONFIRM_IDR).
 */
export function checkoutConfirmationStep(
  tender: TenderMethod,
  totalIdr: number
): 'qris' | 'high_value' | null {
  if (tender === 'qris') return 'qris';
  return requiresHighValueConfirmation(totalIdr) ? 'high_value' : null;
}

/** Kembalian (change) for cash tendered; shortIdr > 0 when the cash is not enough. */
export function computeChange(
  totalIdr: number,
  tenderedIdr: number
): { changeIdr: number; shortIdr: number } {
  const diff = Math.max(0, tenderedIdr) - Math.max(0, totalIdr);
  return { changeIdr: Math.max(0, diff), shortIdr: Math.max(0, -diff) };
}

// ---------------------------------------------------------------------------
// Pre-charge anomaly preview labels
// ---------------------------------------------------------------------------

const FLAG_LABELS: Record<FraudFlagCode, string> = {
  HIGH_VALUE_TRANSACTION: `High value ≥ ${formatIdr(DEFAULT_HIGH_VALUE_ANOMALY_IDR)}`,
  RAPID_FIRE_SCAN_BURST: `Rapid-fire buyer scans (${DEFAULT_RAPID_FIRE_WINDOW_SECONDS}s window)`,
  RAPID_CROSS_BOOTH_SCAN: `Scanned at another booth < ${DEFAULT_CROSS_BOOTH_TELEPORT_SECONDS}s ago`,
  MERCHANT_TERMINAL_BURST: `Booth checkout burst (${DEFAULT_MERCHANT_BURST_WINDOW_SECONDS}s window)`,
};

/** Human labels for the reasons a charge would be flagged, in a stable order. */
export function describeFlagReasons(reasons: readonly FraudFlagCode[]): string[] {
  const order: FraudFlagCode[] = [
    'HIGH_VALUE_TRANSACTION',
    'RAPID_FIRE_SCAN_BURST',
    'RAPID_CROSS_BOOTH_SCAN',
    'MERCHANT_TERMINAL_BURST',
  ];
  return order.filter((code) => reasons.includes(code)).map((code) => FLAG_LABELS[code]);
}
