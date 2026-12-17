import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS } from '../db/seed';
import { mergeEventMeetups, mergeEventScope } from '../lib/eventScope';
import { demoVoidPinLimiter } from '../features/sales/voidPinGuard';
import {
  ApiHttpError,
  apiClient,
  loadLocalDataset,
  toClientDataset,
  visitorQrNotRegisteredMessage,
} from './apiClient';
import { buildLocalLedgerPage } from '../features/sales/demoLedger';

async function freshVisitorPass() {
  apiClient.resetLocalState();
  demoVoidPinLimiter.reset();
  const auth = await apiClient.loginDemo('fresh_buyer');
  const checkIn = await apiClient.checkInEvent(EVENT_IDS.ACTIVE_COMIFURO, { uid_code: 'TKT-DEMO-BYR' }, auth.user.id);
  return checkIn.participant;
}

function boothMenu() {
  const booth = DEMO_SEED_DATA.tenant_events.find((te) => te.id === TENANT_EVENT_IDS.T01)!;
  const menu = DEMO_SEED_DATA.tenant_items.filter((i) => i.tenant_id === booth.tenant_id);
  const foreign = DEMO_SEED_DATA.tenant_items.find((i) => i.tenant_id !== booth.tenant_id)!;
  return { menu, foreign };
}

// ---------------------------------------------------------------------------
// Error copy parity (same literals as the backend, see backend tests)
// ---------------------------------------------------------------------------

test('Demo Mode uses Visitor copy for unknown passes', async () => {
  await freshVisitorPass();
  await assert.rejects(
    apiClient.processPosCheckout({
      client_tx_id: 'demo-unknown-qr',
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
      tenant_event_id: TENANT_EVENT_IDS.T01,
      buyer_qr_code: 'ev-zz9zz9',
      actual_amount_idr: 10_000,
      items: null,
    }),
    (err: unknown) =>
      err instanceof ApiHttpError &&
      err.status === 404 &&
      err.message === 'Visitor QR "EV-ZZ9ZZ9" is not registered in this event.'
  );
  assert.equal(visitorQrNotRegisteredMessage('EV-1'), 'Visitor QR "EV-1" is not registered in this event.');
});

// ---------------------------------------------------------------------------
// Server-side pricing mirror
// ---------------------------------------------------------------------------

test('Demo Mode prices catalog lines from the menu, ignoring tampered client prices', async () => {
  const participant = await freshVisitorPass();
  const { menu, foreign } = boothMenu();
  const [a, b] = menu;

  const res = await apiClient.processPosCheckout(
    {
      client_tx_id: 'demo-tampered',
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
      tenant_event_id: TENANT_EVENT_IDS.T01,
      buyer_qr_code: participant.qr_code,
      actual_amount_idr: 2,
      items: [
        { tenant_item_id: a.id, item_name: 'FREE', unit_price_idr: 1, quantity: 2 },
        { tenant_item_id: b.id, item_name: 'x', unit_price_idr: 0, quantity: 1 },
        { tenant_item_id: null, item_name: 'Tip', unit_price_idr: 5_000, quantity: 1 },
      ],
    },
    { idempotencyKey: 'ignored-in-demo' }
  );
  const expected = a.price_idr * 2 + b.price_idr + 5_000;
  assert.equal(res.transaction.actual_amount_idr, expected);
  assert.equal(res.transaction.items[0].unit_price_idr, a.price_idr);
  assert.equal(res.transaction.items[0].item_name_snapshot, a.item_name);
  assert.equal(res.participant.actual_spent_idr, expected);

  await assert.rejects(
    apiClient.processPosCheckout({
      client_tx_id: 'demo-foreign',
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
      tenant_event_id: TENANT_EVENT_IDS.T01,
      buyer_qr_code: participant.qr_code,
      actual_amount_idr: 1,
      items: [{ tenant_item_id: foreign.id, item_name: 'x', unit_price_idr: 1, quantity: 1 }],
    }),
    /Checkout items must come from this booth's own menu\./
  );
  await assert.rejects(
    apiClient.processPosCheckout({
      client_tx_id: 'demo-zero',
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
      tenant_event_id: TENANT_EVENT_IDS.T01,
      buyer_qr_code: participant.qr_code,
      actual_amount_idr: 1,
      items: [{ tenant_item_id: null, item_name: 'Freebie', unit_price_idr: 0, quantity: 1 }],
    }),
    /Checkout total must be greater than zero\./
  );
});

// ---------------------------------------------------------------------------
// Void PIN limiter mirror
// ---------------------------------------------------------------------------

test('Demo Mode locks void attempts after 5 wrong PINs (429)', async () => {
  const participant = await freshVisitorPass();
  const merchant = await apiClient.loginDemo('merchant');
  const sale = await apiClient.processPosCheckout({
    client_tx_id: 'demo-void-limit',
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    tenant_event_id: TENANT_EVENT_IDS.T01,
    buyer_qr_code: participant.qr_code,
    actual_amount_idr: 30_000,
    items: null,
  });

  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      apiClient.reversePosTransaction({ transaction_id: sale.transaction.id, admin_void_pin: `00000${i}` }, merchant.user.id),
      (err: unknown) => err instanceof ApiHttpError && err.status === 403
    );
  }
  await assert.rejects(
    apiClient.reversePosTransaction({ transaction_id: sale.transaction.id, admin_void_pin: '123456' }, merchant.user.id),
    (err: unknown) =>
      err instanceof ApiHttpError &&
      err.status === 429 &&
      err.message.startsWith('VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in ')
  );

  demoVoidPinLimiter.reset();
  const voided = await apiClient.reversePosTransaction(
    { transaction_id: sale.transaction.id, admin_void_pin: '123456' },
    merchant.user.id
  );
  assert.equal(voided.transaction.status, 'voided');
});

// ---------------------------------------------------------------------------
// Ledger pagination mirror
// ---------------------------------------------------------------------------

test('Demo ledger pages are complete, ordered and flag has_more', async () => {
  apiClient.resetLocalState();
  const ds = loadLocalDataset();
  const total = ds.transactions.length;
  assert.ok(total > 7);

  const seen: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const page = await apiClient.getMasterLedger({ limit: 7, cursor });
    assert.equal(page.total_count, total);
    seen.push(...page.entries.map((e) => e.transaction.id));
    if (!page.has_more) {
      assert.equal(page.next_cursor, null);
      break;
    }
    assert.equal(page.entries.length, 7);
    cursor = page.next_cursor;
  }
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);

  const times = seen.map((id) => Date.parse(ds.transactions.find((t) => t.id === id)!.created_at));
  assert.deepEqual(times, [...times].sort((x, y) => y - x));

  const first = await apiClient.getMasterLedger();
  assert.equal(first.limit, 25);
  assert.equal(first.has_more, total > 25);
  assert.ok(first.entries[0].visitor_qr.startsWith('EV-'));

  const active = buildLocalLedgerPage(ds, { eventId: EVENT_IDS.ACTIVE_COMIFURO, limit: 100, status: 'all' });
  assert.ok(active.entries.every((e) => e.transaction.event_id === EVENT_IDS.ACTIVE_COMIFURO));
  const voided = buildLocalLedgerPage(ds, { limit: 100, status: 'voided' });
  assert.ok(voided.entries.every((e) => e.transaction.status === 'voided'));

  await assert.rejects(
    apiClient.getMasterLedger({ cursor: 'garbage' }),
    /Invalid ledger cursor\. Reload the ledger from the first page\./
  );
});

// ---------------------------------------------------------------------------
// Live refresh merge
// ---------------------------------------------------------------------------

test('mergeEventScope replaces only the refreshed event rows', async () => {
  apiClient.resetLocalState();
  const prev = toClientDataset(loadLocalDataset());
  const scope = await apiClient.getEventScope(EVENT_IDS.ACTIVE_COMIFURO);
  assert.ok(scope.events.every((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO));

  const changedTx = { ...scope.transactions[0], status: 'voided' as const };
  const merged = mergeEventScope(prev, EVENT_IDS.ACTIVE_COMIFURO, {
    ...scope,
    transactions: [changedTx, ...scope.transactions.slice(1)],
  });

  // Other events untouched, refreshed event replaced, nothing duplicated.
  const archivedBefore = prev.transactions.filter((t) => t.event_id === EVENT_IDS.ARCHIVED_CSF);
  const archivedAfter = merged.transactions.filter((t) => t.event_id === EVENT_IDS.ARCHIVED_CSF);
  assert.deepEqual(archivedAfter, archivedBefore);
  assert.equal(merged.transactions.length, prev.transactions.length);
  assert.equal(merged.transactions.find((t) => t.id === changedTx.id)?.status, 'voided');
  assert.equal(merged.tenant_events.length, prev.tenant_events.length);
  assert.equal(new Set(merged.users.map((u) => u.id)).size, merged.users.length);

  const meetupsOnly = mergeEventMeetups(prev, EVENT_IDS.ACTIVE_COMIFURO, []);
  assert.equal(meetupsOnly.event_chat_messages.filter((m) => m.event_id === EVENT_IDS.ACTIVE_COMIFURO).length, 0);
  assert.equal(
    meetupsOnly.event_chat_messages.length,
    prev.event_chat_messages.filter((m) => m.event_id !== EVENT_IDS.ACTIVE_COMIFURO).length
  );
});

test('live stream is skipped entirely in Demo Mode', async () => {
  const controller = new AbortController();
  const connected = await apiClient.streamEventUpdates(EVENT_IDS.ACTIVE_COMIFURO, () => undefined, {
    signal: controller.signal,
  });
  assert.equal(connected, false);
});
