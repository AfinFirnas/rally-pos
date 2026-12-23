import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BRAND_IDS, DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS } from '../db/seed';
import { addCatalogItem, changeLineQuantity, cartLineKey } from '../features/sales/posCart';
import {
  deductStock,
  effectiveStock,
  formatStockCompact,
  formatStockCount,
  mergeStockItems,
  pendingStockChanges,
  setStockDraft,
  stepStockDraft,
  typeStockDraft,
  type StockDrafts,
  parseStockInput,
  restoreStock,
  stockBadgeClass,
  stockBadgeLabel,
  stockCap,
  stockLevel,
  stockTileLabel,
} from '../features/sales/itemStock';
import { demoVoidPinLimiter } from '../features/sales/voidPinGuard';
import type { TenantItem } from '../types/types';
import { ApiHttpError, apiClient, isOutOfStockError, loadLocalDataset } from './apiClient';

const booth = DEMO_SEED_DATA.tenant_events.find((te) => te.id === TENANT_EVENT_IDS.T01)!;

function item(overrides: Partial<TenantItem> = {}): TenantItem {
  return {
    id: 'item-a',
    tenant_id: 'brand',
    item_name: 'Sticker',
    price_idr: 10_000,
    sort_order: 1,
    is_active: true,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('stock levels, badge labels and tile pills', () => {
  assert.equal(stockLevel(null), 'unlimited');
  assert.equal(stockLevel(undefined), 'unlimited');
  assert.equal(stockLevel(0), 'sold_out');
  assert.equal(stockLevel(3), 'low');
  assert.equal(stockLevel(1), 'low');
  assert.equal(stockLevel(4), 'in_stock');
  assert.equal(stockBadgeLabel(12), '12 in stock');
  assert.equal(stockBadgeLabel(0), 'Sold Out');
  assert.equal(stockBadgeLabel(null), 'Unlimited');
  assert.equal(stockTileLabel(null), null);
  assert.equal(stockTileLabel(8), '8 left');
  assert.equal(stockTileLabel(0), 'Sold Out');
  // Theme-safe token classes: amber for low, rose for sold out.
  assert.match(stockBadgeClass(2), /text-warning-300/);
  assert.match(stockBadgeClass(0), /text-danger-300/);
  assert.equal(stockCap(item()), Number.POSITIVE_INFINITY);
  assert.equal(stockCap(item({ stock_qty: 2 })), 2);
});

test('parseStockInput: blank = unlimited, digits only, no negatives', () => {
  assert.equal(parseStockInput(''), null);
  assert.equal(parseStockInput('  '), null);
  assert.equal(parseStockInput('0'), 0);
  assert.equal(parseStockInput('12'), 12);
  assert.equal(parseStockInput('-1'), undefined);
  assert.equal(parseStockInput('1.5'), undefined);
  assert.equal(parseStockInput('99999999'), undefined);
});

test('cart caps at remaining stock; sold out never enters the cart', () => {
  const tracked = item({ stock_qty: 2 });
  let cart = addCatalogItem([], tracked);
  cart = addCatalogItem(cart, tracked);
  cart = addCatalogItem(cart, tracked);
  assert.equal(cart[0].quantity, 2);
  const key = cartLineKey(cart[0]);
  assert.equal(changeLineQuantity(cart, key, +1, 2)[0].quantity, 2);
  assert.equal(changeLineQuantity(cart, key, -1, 2)[0].quantity, 1);
  assert.deepEqual(addCatalogItem([], item({ stock_qty: 0 })), []);
  // Unlimited items behave exactly as before.
  let open = addCatalogItem([], item());
  open = addCatalogItem(open, item());
  open = addCatalogItem(open, item());
  assert.equal(open[0].quantity, 3);
});

test('deductStock is all-or-nothing and restoreStock skips unlimited items', () => {
  const menu = [item({ id: 'a', stock_qty: 5 }), item({ id: 'b', stock_qty: 1 }), item({ id: 'c' })];
  const line = (id: string, quantity: number) => ({
    tenant_item_id: id,
    item_name: id,
    unit_price_idr: 1,
    quantity,
  });
  const short = deductStock(menu, [line('a', 1), line('b', 2)]);
  assert.equal(short.ok, false);
  if (!short.ok) assert.deepEqual([short.error.tenant_item_id, short.error.available_qty], ['b', 1]);

  const ok = deductStock(menu, [line('a', 2), line('b', 1), line('c', 9)]);
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(ok.menu.map((i) => i.stock_qty ?? null), [3, 0, null]);
    const back = restoreStock(ok.menu, [line('a', 2), line('b', 1), line('c', 9)]);
    assert.deepEqual(back.menu.map((i) => i.stock_qty ?? null), [5, 1, null]);
  }
  assert.deepEqual(
    mergeStockItems(menu, [item({ id: 'b', stock_qty: 0 })]).map((i) => i.stock_qty ?? null),
    [5, 0, null]
  );
});

test('compact badge / pill formatting for large stock counts', () => {
  assert.equal(formatStockCount(30_000), '30,000');
  assert.equal(stockBadgeLabel(30_000), '30,000 in stock');
  assert.equal(stockBadgeLabel(1_000_000), '1,000,000 in stock');
  assert.equal(stockBadgeLabel(10), '10 in stock');
  assert.equal(formatStockCompact(9_999), '9999');
  assert.equal(formatStockCompact(10_000), '10k');
  assert.equal(formatStockCompact(30_999), '30k'); // rounds down, never overstates
  assert.equal(formatStockCompact(1_000_000), '1M');
  assert.equal(stockTileLabel(30_000), '30k left');
  assert.equal(stockTileLabel(2), '2 left');
});

test('stock drafts: -, +, typed and Unlimited stay local until saved', () => {
  const tracked = item({ id: 't', stock_qty: 5 });
  const open = item({ id: 'u' });
  let drafts: StockDrafts = {};

  drafts = stepStockDraft(drafts, tracked, +1);
  assert.equal(effectiveStock(tracked, drafts), 6);
  assert.equal(tracked.stock_qty, 5, 'saved value untouched');
  // Stepping back to the saved value makes the row clean again.
  drafts = stepStockDraft(drafts, tracked, -1);
  assert.deepEqual(drafts, {});

  // - never goes below 0; + on Unlimited starts tracking at 1; - on Unlimited is a no-op.
  assert.equal(effectiveStock(tracked, setStockDraft({}, tracked, -4)), 0);
  assert.equal(effectiveStock(open, stepStockDraft({}, open, +1)), 1);
  assert.deepEqual(stepStockDraft({}, open, -1), {});

  // Typing: digits only, blank = Unlimited, oversize clamps to the max.
  assert.equal(effectiveStock(tracked, typeStockDraft({}, tracked, '30000')), 30_000);
  assert.equal(effectiveStock(tracked, typeStockDraft({}, tracked, '1a0')), 10);
  assert.equal(effectiveStock(tracked, typeStockDraft({}, tracked, '')), null);
  assert.equal(effectiveStock(tracked, typeStockDraft({}, tracked, '9999999')), 1_000_000);
  assert.deepEqual(typeStockDraft({}, open, ''), {}, 'blank on an Unlimited row is no change');

  // Unlimited (infinity button) on a tracked row.
  drafts = setStockDraft({}, tracked, null);
  assert.equal(effectiveStock(tracked, drafts), null);
});

test('pendingStockChanges lists only real edits (what Save sends; Discard clears all)', () => {
  const a = item({ id: 'a', stock_qty: 2 });
  const b = item({ id: 'b' });
  const c = item({ id: 'c', stock_qty: 0 });
  let drafts: StockDrafts = {};
  drafts = typeStockDraft(drafts, a, '100');
  drafts = stepStockDraft(drafts, b, +1);
  drafts = { ...drafts, gone: 4 }; // draft for an item deleted meanwhile
  assert.deepEqual(pendingStockChanges([a, b, c], drafts), [
    { id: 'a', stock_qty: 100 },
    { id: 'b', stock_qty: 1 },
  ]);
  // After Save the menu holds the new values: nothing is pending any more.
  const saved = [{ ...a, stock_qty: 100 }, { ...b, stock_qty: 1 }, c];
  assert.deepEqual(pendingStockChanges(saved, drafts), []);
  // Discard = empty drafts: rows show their saved values again.
  assert.deepEqual(pendingStockChanges([a, b, c], {}), []);
  assert.equal(effectiveStock(a, {}), 2);
});

// ---------------------------------------------------------------------------
// Demo Mode parity (apiClient fallback)
// ---------------------------------------------------------------------------

async function demoMerchant() {
  apiClient.resetLocalState();
  demoVoidPinLimiter.reset();
  return apiClient.loginDemo('merchant');
}

function walkUp(clientTxId: string, itemId: string, quantity: number) {
  return apiClient.processPosCheckout({
    client_tx_id: clientTxId,
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    tenant_event_id: TENANT_EVENT_IDS.T01,
    buyer_qr_code: null,
    actual_amount_idr: 1,
    items: [{ tenant_item_id: itemId, item_name: 'x', unit_price_idr: 1, quantity }],
  });
}

function stockOf(itemId: string): number | null {
  return loadLocalDataset().tenant_items.find((i) => i.id === itemId)?.stock_qty ?? null;
}

test('Demo Mode: create / edit / clear stock and reject negatives', async () => {
  await demoMerchant();
  const { item: created } = await apiClient.createBoothItem(booth.tenant_id, {
    item_name: 'Limited Pin',
    price_idr: 20_000,
    stock_qty: 2,
  });
  assert.equal(created.stock_qty, 2);
  const { item: unlimited } = await apiClient.createBoothItem(booth.tenant_id, {
    item_name: 'Open Pin',
    price_idr: 20_000,
  });
  assert.equal(unlimited.stock_qty, null);

  assert.equal((await apiClient.updateBoothItem(booth.tenant_id, created.id, { stock_qty: 9 })).item.stock_qty, 9);
  assert.equal(
    (await apiClient.updateBoothItem(booth.tenant_id, created.id, { price_idr: 25_000 })).item.stock_qty,
    9
  );
  assert.equal((await apiClient.updateBoothItem(booth.tenant_id, created.id, { stock_qty: null })).item.stock_qty, null);
  await assert.rejects(
    apiClient.updateBoothItem(booth.tenant_id, created.id, { stock_qty: -1 }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 422
  );
});

test('Demo Mode: checkout deducts, blocks sold out with 409, void restores', async () => {
  const merchant = await demoMerchant();
  const { item: pin } = await apiClient.createBoothItem(booth.tenant_id, {
    item_name: 'Limited Pin',
    price_idr: 20_000,
    stock_qty: 2,
  });

  await assert.rejects(walkUp('demo-stock-over', pin.id, 3), (err: unknown) => {
    assert.ok(isOutOfStockError(err));
    assert.equal(err.status, 409);
    assert.equal(err.stock.available_qty, 2);
    assert.match(err.message, /Only 2 of "Limited Pin"/);
    return true;
  });
  assert.equal(stockOf(pin.id), 2);

  const sale = await walkUp('demo-stock-sale', pin.id, 2);
  assert.equal(stockOf(pin.id), 0);
  assert.deepEqual(sale.stock_items?.map((i) => [i.id, i.stock_qty]), [[pin.id, 0]]);

  // Replaying the same client_tx_id never deducts again.
  const replay = await walkUp('demo-stock-sale', pin.id, 2);
  assert.equal(replay.transaction.id, sale.transaction.id);
  assert.equal(stockOf(pin.id), 0);

  await assert.rejects(walkUp('demo-stock-sold-out', pin.id, 1), (err: unknown) => {
    assert.ok(isOutOfStockError(err));
    assert.match(err.message, /sold out/);
    return true;
  });

  const voided = await apiClient.reversePosTransaction(
    { transaction_id: sale.transaction.id, admin_void_pin: '123456' },
    merchant.user.id
  );
  assert.equal(stockOf(pin.id), 2);
  assert.deepEqual(voided.stock_items?.map((i) => [i.id, i.stock_qty]), [[pin.id, 2]]);
});

test('Demo Mode: Save Stock Changes persists every pending draft', async () => {
  await demoMerchant();
  const x = (await apiClient.createBoothItem(booth.tenant_id, { item_name: 'X', price_idr: 1_000, stock_qty: 3 })).item;
  const y = (await apiClient.createBoothItem(booth.tenant_id, { item_name: 'Y', price_idr: 1_000 })).item;
  let drafts: StockDrafts = {};
  drafts = typeStockDraft(drafts, x, '30000');
  drafts = stepStockDraft(drafts, y, +1);
  // Nothing persisted while editing drafts.
  assert.deepEqual([stockOf(x.id), stockOf(y.id)], [3, null]);
  for (const change of pendingStockChanges([x, y], drafts)) {
    await apiClient.updateBoothItem(booth.tenant_id, change.id, { stock_qty: change.stock_qty });
  }
  assert.deepEqual([stockOf(x.id), stockOf(y.id)], [30_000, 1]);
});

test('Demo Mode: multi-item cart short on one line deducts nothing', async () => {
  await demoMerchant();
  const a = (await apiClient.createBoothItem(booth.tenant_id, { item_name: 'A', price_idr: 1_000, stock_qty: 5 })).item;
  const b = (await apiClient.createBoothItem(booth.tenant_id, { item_name: 'B', price_idr: 1_000, stock_qty: 1 })).item;
  await assert.rejects(
    apiClient.processPosCheckout({
      client_tx_id: 'demo-stock-multi',
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
      tenant_event_id: TENANT_EVENT_IDS.T01,
      buyer_qr_code: null,
      actual_amount_idr: 1,
      items: [
        { tenant_item_id: a.id, item_name: 'A', unit_price_idr: 1, quantity: 1 },
        { tenant_item_id: b.id, item_name: 'B', unit_price_idr: 1, quantity: 2 },
      ],
    }),
    (err: unknown) => isOutOfStockError(err)
  );
  assert.deepEqual([stockOf(a.id), stockOf(b.id)], [5, 1]);
  assert.equal(BRAND_IDS.KITSUNE, booth.tenant_id);
});

// ---------------------------------------------------------------------------
// Visitor Stamp Passport: booth details only, never the seller's menu
// ---------------------------------------------------------------------------

test('Stamp Passport booth modal shows details, not a merchandise list', () => {
  const src = ['BuyerDashboardPanel', 'StampPassportSection', 'BoothDetailsModal']
    .map((name) => readFileSync(path.join(process.cwd(), 'src', 'components', 'buyer', `${name}.tsx`), 'utf8'))
    .join('\n');
  assert.match(src, /Tap any booth for booth details\./);
  assert.doesNotMatch(src, /preview its menu/);
  assert.doesNotMatch(src, /Booth Menu/);
  assert.doesNotMatch(src, /tenant_items/);
  assert.doesNotMatch(src, /stock_qty/);
  assert.match(src, /social_handle/);
});
