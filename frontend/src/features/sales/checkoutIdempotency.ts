import type { CheckoutItemInput } from '../../types/types';

/**
 * One pending checkout attempt: its Idempotency-Key and client_tx_id stay the
 * same across retries of the SAME sale (same visitor, booth and cart), so a
 * retry after a dropped response replays the original order instead of
 * charging twice. A different cart or visitor starts a fresh attempt, and a
 * completed sale clears it.
 */
export interface PendingCheckout {
  fingerprint: string;
  idempotencyKey: string;
  clientTxId: string;
}

export interface CheckoutAttemptInput {
  eventId: string;
  tenantEventId: string;
  participantId: string;
  items: readonly CheckoutItemInput[];
}

export function checkoutFingerprint(input: CheckoutAttemptInput): string {
  return JSON.stringify([
    input.eventId,
    input.tenantEventId,
    input.participantId,
    input.items.map((line) => [
      line.tenant_item_id ?? null,
      line.item_name,
      line.unit_price_idr,
      line.quantity,
    ]),
  ]);
}

export function createIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Reuse `current` when it belongs to the same sale, otherwise mint a new
 * attempt. `newClientTxId` is injected so callers keep their own id format.
 */
export function resolveCheckoutAttempt(
  current: PendingCheckout | null,
  input: CheckoutAttemptInput,
  newClientTxId: () => string,
  newKey: () => string = createIdempotencyKey
): PendingCheckout {
  const fingerprint = checkoutFingerprint(input);
  if (current && current.fingerprint === fingerprint) {
    return current;
  }
  return { fingerprint, idempotencyKey: newKey(), clientTxId: newClientTxId() };
}
