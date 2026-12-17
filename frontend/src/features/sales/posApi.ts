/**
 * POS terminal: checkout and void (backend/app/sales/routes/pos.py), with
 * Demo Mode fallbacks in demoCheckout.ts and demoVoid.ts.
 */
import { getLocalSessionUserId } from '../../services/api/authStorage';
import { requestWithFallback } from '../../services/api/http';
import { mutateLocalDataset } from '../../services/api/localStore';
import { demoCheckout } from './demoCheckout';
import { demoReverseSale } from './demoVoid';
import type {
  PosCheckoutOptions,
  PosCheckoutRequest,
  PosCheckoutResponse,
  PosReverseRequest,
  PosReverseResponse,
} from './salesContracts';

export const posApi = {
  async processPosCheckout(
    payload: PosCheckoutRequest,
    options: PosCheckoutOptions = {}
  ): Promise<PosCheckoutResponse> {
    const headers: Record<string, string> = {};
    if (options.idempotencyKey) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }
    return requestWithFallback<PosCheckoutResponse>(
      '/api/pos/checkout',
      { method: 'POST', body: JSON.stringify(payload), headers },
      () => mutateLocalDataset((prev) => demoCheckout(prev, payload))
    );
  },

  async reversePosTransaction(payload: PosReverseRequest, actorUserId?: string): Promise<PosReverseResponse> {
    return requestWithFallback<PosReverseResponse>(
      '/api/pos/reverse',
      { method: 'POST', body: JSON.stringify(payload) },
      () => mutateLocalDataset((prev) => demoReverseSale(prev, payload, actorUserId ?? getLocalSessionUserId()))
    );
  },
};
