/**
 * Demo Mode building blocks shared by checkout, void, claim and revoke:
 * server-side pricing, stock, receipt lines, booth stamps and running totals.
 * Each mirrors a helper in backend/app/sales.
 */
import { cartTotalIdr, countTotalBuyers, CUSTOM_AMOUNT_ITEM_NAME } from './ledgerEngine';
import { deductStock, outOfStockMessage } from './itemStock';
import { ApiHttpError } from '../../services/api/http';
import { createUuid } from '../../services/api/localStore';
import { soldAlbumId } from '../digital/demoEntitlements';
import { CHECKOUT_FOREIGN_ITEMS_MESSAGE, CHECKOUT_ZERO_TOTAL_MESSAGE, STOCK_INVALID_MESSAGE } from './salesContracts';
import type {
  CheckoutItemInput,
  DemoSeedDataset,
  Stamp,
  TenantEvent,
  TenantItem,
  Transaction,
  TransactionItem,
  UserRecord,
} from '../../types/types';

export interface PricedLine extends CheckoutItemInput {
  digital_album_id?: string | null;
}

/**
 * Mirror of backend price_checkout_lines(): catalog lines always take the
 * current menu price and name (client prices/totals are ignored), ad-hoc
 * lines keep the typed amount, and a keypad-only sale becomes one
 * "Custom Amount" line.
 */
export function priceCheckoutLines(
  lines: readonly CheckoutItemInput[],
  menu: readonly TenantItem[],
  brandId: string,
  keypadAmountIdr: number
): { lines: PricedLine[]; totalIdr: number } {
  let priced: PricedLine[];
  if (lines.length === 0) {
    priced = [
      { tenant_item_id: null, item_name: CUSTOM_AMOUNT_ITEM_NAME, unit_price_idr: keypadAmountIdr, quantity: 1 },
    ];
  } else {
    priced = lines.map((line) => {
      if (!line.tenant_item_id) {
        const { item_name, unit_price_idr, quantity } = line;
        return {
          tenant_item_id: null,
          item_name: item_name.trim() || CUSTOM_AMOUNT_ITEM_NAME,
          unit_price_idr,
          quantity,
        };
      }
      const item = menu.find((i) => i.id.toLowerCase() === line.tenant_item_id!.toLowerCase());
      if (!item || item.tenant_id !== brandId) {
        throw new ApiHttpError(CHECKOUT_FOREIGN_ITEMS_MESSAGE, 422);
      }
      return {
        tenant_item_id: item.id,
        item_name: item.item_name,
        unit_price_idr: item.price_idr,
        quantity: line.quantity,
        // Which photo pack the line unlocks comes from the menu, never from the client.
        digital_album_id: soldAlbumId(item),
      };
    });
  }
  const totalIdr = cartTotalIdr(priced);
  if (totalIdr <= 0) {
    throw new ApiHttpError(CHECKOUT_ZERO_TOTAL_MESSAGE, 422);
  }
  return { lines: priced, totalIdr };
}

/** Mirror of the backend 422 for a negative / non-integer stock. */
export function assertValidStock(stockQty: number | null | undefined): void {
  if (stockQty === undefined || stockQty === null) return;
  if (!Number.isSafeInteger(stockQty) || stockQty < 0) {
    throw new ApiHttpError(STOCK_INVALID_MESSAGE, 422);
  }
}

/** Mirror of backend deduct_stock(): all or nothing, throws the same 409. */
export function demoDeductStock(
  menu: readonly TenantItem[],
  lines: readonly CheckoutItemInput[]
): { menu: TenantItem[]; touched: TenantItem[] } {
  const res = deductStock(menu, lines);
  if (!res.ok) {
    throw new ApiHttpError(outOfStockMessage(res.error.item_name, res.error.available_qty), 409, {
      stock: res.error,
    });
  }
  return res;
}

/** Immutable receipt lines for a sale (lines already server-priced). */
export function toTransactionItems(
  transactionId: string,
  pricedLines: readonly PricedLine[],
  createdAt: string
): TransactionItem[] {
  return pricedLines.map((line) => ({
    id: createUuid(),
    transaction_id: transactionId,
    tenant_item_id: line.tenant_item_id ?? null,
    item_name_snapshot: line.item_name,
    unit_price_idr: line.unit_price_idr,
    quantity: line.quantity,
    subtotal_idr: line.unit_price_idr * line.quantity,
    digital_album_id: line.digital_album_id ?? null,
    created_at: createdAt,
  }));
}

/** 24 random bytes as URL-safe base64 (32 chars), like secrets.token_urlsafe(24). */
export function createClaimToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ----------------------------------------------------------------------------
// Booth stamps
// ----------------------------------------------------------------------------
export function findBoothStamp(
  ds: DemoSeedDataset,
  where: { eventId?: string; participantId: string | null; boothId: string }
): Stamp | undefined {
  return ds.stamps.find(
    (s) =>
      (where.eventId === undefined || s.event_id === where.eventId) &&
      s.participant_id === where.participantId &&
      s.tenant_event_id === where.boothId &&
      s.stamp_type === 'booth'
  );
}

export function newBoothStamp(eventId: string, participantId: string, boothId: string, nowIso: string): Stamp {
  return {
    id: createUuid(),
    event_id: eventId,
    participant_id: participantId,
    tenant_event_id: boothId,
    stamp_type: 'booth',
    unlocked_at: nowIso,
  };
}

// ----------------------------------------------------------------------------
// Running totals
// ----------------------------------------------------------------------------
/** The booth with total_buyers recounted from the transactions it will have. */
export function withBoothTotals(
  booth: TenantEvent,
  transactions: readonly Transaction[],
  changes: Partial<TenantEvent>
): TenantEvent {
  return { ...booth, ...changes, total_buyers: countTotalBuyers(transactions, booth.id) };
}

/**
 * Add (+1) or take back (-1, floored at 0) a sale amount on the visitor's
 * lifetime spend and the seller's lifetime sales. A user who is both the
 * visitor and the seller only gets the visitor change, as in every Demo Mode
 * flow so far.
 */
export function adjustLifetimeTotals<T extends UserRecord>(
  users: readonly T[],
  change: { visitorUserId?: string | null; sellerUserId?: string | null; amountIdr: number; direction: 1 | -1 }
): T[] {
  const apply = (current: number) =>
    change.direction === 1 ? current + change.amountIdr : Math.max(0, current - change.amountIdr);
  return users.map((u) => {
    if (change.visitorUserId && u.id === change.visitorUserId) {
      return { ...u, lifetime_actual_spent_idr: apply(u.lifetime_actual_spent_idr) };
    }
    if (change.sellerUserId && u.id === change.sellerUserId) {
      return { ...u, lifetime_sales_idr: apply(u.lifetime_sales_idr) };
    }
    return u;
  });
}
