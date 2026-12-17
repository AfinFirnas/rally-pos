import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCheckoutAttempt, type CheckoutAttemptInput } from './checkoutIdempotency';

const sale: CheckoutAttemptInput = {
  eventId: 'e1',
  tenantEventId: 'te1',
  participantId: 'p1',
  items: [{ tenant_item_id: 'i1', item_name: 'Shikishi', unit_price_idr: 75_000, quantity: 1 }],
};

function counter(prefix: string) {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

test('retries of the same pending sale reuse the key and client_tx_id', () => {
  const txIds = counter('pos');
  const keys = counter('key');
  const first = resolveCheckoutAttempt(null, sale, txIds, keys);
  const retry = resolveCheckoutAttempt(first, { ...sale, items: [...sale.items] }, txIds, keys);
  assert.equal(retry, first);
  assert.equal(retry.idempotencyKey, 'key-1');
  assert.equal(retry.clientTxId, 'pos-1');
});

test('a changed cart or visitor starts a fresh attempt', () => {
  const txIds = counter('pos');
  const keys = counter('key');
  const first = resolveCheckoutAttempt(null, sale, txIds, keys);

  const moreItems = resolveCheckoutAttempt(
    first,
    { ...sale, items: [{ ...sale.items[0], quantity: 2 }] },
    txIds,
    keys
  );
  assert.notEqual(moreItems.idempotencyKey, first.idempotencyKey);
  assert.notEqual(moreItems.clientTxId, first.clientTxId);

  const otherVisitor = resolveCheckoutAttempt(moreItems, { ...sale, participantId: 'p2' }, txIds, keys);
  assert.notEqual(otherVisitor.idempotencyKey, moreItems.idempotencyKey);
});

test('after a completed sale (attempt cleared) the same cart gets a new key', () => {
  const txIds = counter('pos');
  const keys = counter('key');
  const first = resolveCheckoutAttempt(null, sale, txIds, keys);
  const next = resolveCheckoutAttempt(null, sale, txIds, keys);
  assert.notEqual(next.idempotencyKey, first.idempotencyKey);
});

test('default keys are UUIDs', () => {
  const attempt = resolveCheckoutAttempt(null, sale, () => 'pos-x');
  assert.match(attempt.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});
