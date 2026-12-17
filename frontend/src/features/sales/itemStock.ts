// ============================================================================
// PHASE 13: PER-SKU STOCK (tenant_items.stock_qty) — seller-only helpers
//
//   null / undefined = unlimited (untracked)   > 0 = tracked   0 = Sold Out
//
// The backend decrements stock atomically at checkout and restores it on void;
// these helpers mirror that for the POS cart cap, tile badges and Demo Mode.
// Stock is never shown to visitors (the API does not even send menus to them).
// ============================================================================

import type { CheckoutItemInput, TenantItem } from '../../types/types';

export const LOW_STOCK_THRESHOLD = 3;
export const MAX_STOCK_QTY = 1_000_000;
export const OUT_OF_STOCK_CODE = 'OUT_OF_STOCK';

export type StockLevel = 'unlimited' | 'in_stock' | 'low' | 'sold_out';

export function isTracked(stockQty: number | null | undefined): stockQty is number {
  return typeof stockQty === 'number';
}

export function stockLevel(stockQty: number | null | undefined): StockLevel {
  if (!isTracked(stockQty)) return 'unlimited';
  if (stockQty <= 0) return 'sold_out';
  if (stockQty <= LOW_STOCK_THRESHOLD) return 'low';
  return 'in_stock';
}

export function isSoldOut(item: Pick<TenantItem, 'stock_qty'>): boolean {
  return stockLevel(item.stock_qty) === 'sold_out';
}

const COUNT_FORMAT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** Full count with thousands separators: 30000 -> "30,000". */
export function formatStockCount(qty: number): string {
  return COUNT_FORMAT.format(qty);
}

/**
 * Short count for narrow POS pills: below 10,000 the exact number, from
 * 10,000 whole thousands ("30k"), from 1,000,000 whole millions ("1M").
 * Rounds DOWN so a pill never promises more stock than there is.
 */
export function formatStockCompact(qty: number): string {
  if (qty >= 1_000_000) return `${Math.floor(qty / 1_000_000)}M`;
  if (qty >= 10_000) return `${Math.floor(qty / 1_000)}k`;
  return String(qty);
}

/** Booth Setup badge text: "Unlimited", "30,000 in stock", "Sold Out". */
export function stockBadgeLabel(stockQty: number | null | undefined): string {
  const level = stockLevel(stockQty);
  if (level === 'unlimited') return 'Unlimited';
  if (level === 'sold_out') return 'Sold Out';
  return `${formatStockCount(stockQty as number)} in stock`;
}

/** POS tile pill text (null for unlimited items: their tiles stay clean). */
export function stockTileLabel(stockQty: number | null | undefined): string | null {
  const level = stockLevel(stockQty);
  if (level === 'unlimited') return null;
  if (level === 'sold_out') return 'Sold Out';
  return `${formatStockCompact(stockQty as number)} left`;
}

// ---------------------------------------------------------------------------
// Booth Setup draft editing: -, +, typed numbers and "Unlimited" stay local
// until the Tenant presses "Save Stock Changes".
// ---------------------------------------------------------------------------

/** itemId -> pending stock (null = Unlimited). Missing key = no pending edit. */
export type StockDrafts = Readonly<Record<string, number | null>>;

function savedStock(item: Pick<TenantItem, 'stock_qty'>): number | null {
  return isTracked(item.stock_qty) ? item.stock_qty : null;
}

/** What a row shows: its pending draft, else the saved value. */
export function effectiveStock(item: Pick<TenantItem, 'id' | 'stock_qty'>, drafts: StockDrafts): number | null {
  return Object.prototype.hasOwnProperty.call(drafts, item.id) ? drafts[item.id] : savedStock(item);
}

/** Sets a row's draft; a draft equal to the saved value is dropped (row is clean again). */
export function setStockDraft(
  drafts: StockDrafts,
  item: Pick<TenantItem, 'id' | 'stock_qty'>,
  next: number | null
): StockDrafts {
  const clamped = next === null ? null : Math.min(MAX_STOCK_QTY, Math.max(0, Math.trunc(next)));
  const rest = { ...drafts };
  delete rest[item.id];
  return clamped === savedStock(item) ? rest : { ...rest, [item.id]: clamped };
}

/** - / + stepper on the draft. + on an Unlimited row starts tracking at 1; - stops at 0. */
export function stepStockDraft(
  drafts: StockDrafts,
  item: Pick<TenantItem, 'id' | 'stock_qty'>,
  delta: number
): StockDrafts {
  const current = effectiveStock(item, drafts);
  if (current === null) return delta > 0 ? setStockDraft(drafts, item, 1) : drafts;
  return setStockDraft(drafts, item, current + delta);
}

/** Typed input -> draft: digits only, blank = Unlimited, oversize clamps to the max. */
export function typeStockDraft(
  drafts: StockDrafts,
  item: Pick<TenantItem, 'id' | 'stock_qty'>,
  raw: string
): StockDrafts {
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return setStockDraft(drafts, item, null);
  return setStockDraft(drafts, item, Number.parseInt(digits.slice(0, 7), 10));
}

/** The edits Save would send, in menu order (drafts for deleted items are skipped). */
export function pendingStockChanges(
  items: readonly Pick<TenantItem, 'id' | 'stock_qty'>[],
  drafts: StockDrafts
): { id: string; stock_qty: number | null }[] {
  return items
    .filter((i) => Object.prototype.hasOwnProperty.call(drafts, i.id) && drafts[i.id] !== savedStock(i))
    .map((i) => ({ id: i.id, stock_qty: drafts[i.id] }));
}

/**
 * Sky-Hours token classes per level. The -300 text shades flip to -700 on the
 * light Morning theme (tailwind LIGHT_FLIP), keeping WCAG AA on every sky.
 */
export function stockBadgeClass(stockQty: number | null | undefined): string {
  switch (stockLevel(stockQty)) {
    case 'sold_out':
      return 'border-danger-400/50 bg-danger-500/15 text-danger-300';
    case 'low':
      return 'border-warning-400/50 bg-warning-500/15 text-warning-300';
    case 'in_stock':
      return 'border-line bg-raised text-ink-soft';
    default:
      return 'border-line bg-transparent text-ink-muted';
  }
}

/** Max quantity a cart line may hold (Infinity for unlimited items). */
export function stockCap(item: Pick<TenantItem, 'stock_qty'> | undefined): number {
  if (!item || !isTracked(item.stock_qty)) return Number.POSITIVE_INFINITY;
  return Math.max(0, item.stock_qty);
}

/** Parses a Booth Setup stock field: '' = unlimited (null); invalid = undefined. */
export function parseStockInput(raw: string): number | null | undefined {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(n) || n > MAX_STOCK_QTY) return undefined;
  return n;
}

export function outOfStockMessage(itemName: string, availableQty: number): string {
  return availableQty <= 0
    ? `"${itemName}" is sold out.`
    : `Only ${availableQty} of "${itemName}" left in stock.`;
}

export interface OutOfStockInfo {
  code: typeof OUT_OF_STOCK_CODE;
  tenant_item_id: string;
  item_name: string;
  requested_qty: number;
  available_qty: number;
}

/** Sum of cart quantities per catalog item (split lines of one item add up). */
export function quantitiesByItem(lines: readonly CheckoutItemInput[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const line of lines) {
    if (!line.tenant_item_id) continue;
    const key = line.tenant_item_id.toLowerCase();
    totals.set(key, (totals.get(key) ?? 0) + line.quantity);
  }
  return totals;
}

/**
 * Demo Mode mirror of backend deduct_stock(): all-or-nothing. Returns the new
 * menu plus the order's items, or the first line that does not fit.
 */
export function deductStock(
  menu: readonly TenantItem[],
  lines: readonly CheckoutItemInput[]
):
  | { ok: true; menu: TenantItem[]; touched: TenantItem[] }
  | { ok: false; error: OutOfStockInfo } {
  const wanted = [...quantitiesByItem(lines).entries()].sort(([a], [b]) => a.localeCompare(b));
  const byId = new Map(menu.map((i) => [i.id.toLowerCase(), i]));
  for (const [id, qty] of wanted) {
    const item = byId.get(id);
    if (!item || !isTracked(item.stock_qty)) continue;
    if (item.stock_qty < qty) {
      return {
        ok: false,
        error: {
          code: OUT_OF_STOCK_CODE,
          tenant_item_id: item.id,
          item_name: item.item_name,
          requested_qty: qty,
          available_qty: Math.max(0, item.stock_qty),
        },
      };
    }
  }
  const want = new Map(wanted);
  const next = menu.map((i) => {
    const qty = want.get(i.id.toLowerCase());
    return qty !== undefined && isTracked(i.stock_qty) ? { ...i, stock_qty: i.stock_qty - qty } : i;
  });
  return { ok: true, menu: next, touched: next.filter((i) => want.has(i.id.toLowerCase())) };
}

/** Demo Mode mirror of backend restore_stock(): tracked items only. */
export function restoreStock(
  menu: readonly TenantItem[],
  lines: readonly Pick<CheckoutItemInput, 'tenant_item_id' | 'quantity'>[]
): { menu: TenantItem[]; touched: TenantItem[] } {
  const back = quantitiesByItem(lines as CheckoutItemInput[]);
  const next = menu.map((i) => {
    const qty = back.get(i.id.toLowerCase());
    return qty !== undefined && isTracked(i.stock_qty) ? { ...i, stock_qty: i.stock_qty + qty } : i;
  });
  return { menu: next, touched: next.filter((i) => back.has(i.id.toLowerCase())) };
}

/** Upserts fresh stock rows (from a checkout / void response) into a menu. */
export function mergeStockItems(menu: readonly TenantItem[], fresh: readonly TenantItem[] | undefined): TenantItem[] {
  if (!fresh || fresh.length === 0) return [...menu];
  const byId = new Map(fresh.map((i) => [i.id, i]));
  return menu.map((i) => {
    const f = byId.get(i.id);
    return f ? { ...i, stock_qty: f.stock_qty ?? null } : i;
  });
}
