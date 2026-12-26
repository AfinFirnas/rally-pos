/**
 * Walk-up Claim Receipts (backend/app/sales/routes/orders.py), with Demo Mode
 * fallbacks in demoClaims.ts.
 */
import { getLocalSessionUserId } from '../../services/api/authStorage';
import { publishDemoLiveEvent } from '../../services/api/demoLiveEvents';
import { requestWithFallback } from '../../services/api/http';
import { mutateLocalDataset } from '../../services/api/localStore';
import { demoClaimOrder, demoRevokeClaim, type ClaimOutcome } from './demoClaims';
import type { ClaimOrderResponse, RevokeClaimResponse } from './salesContracts';

export const claimsApi = {
  /**
   * Bind an unclaimed walk-up sale to the signed-in visitor's pass.
   * 404 unknown · 409 claimed by someone else · 410 expired / voided ·
   * 428 no pass for the event yet (token not consumed).
   */
  async claimOrder(claimToken: string, userId?: string): Promise<ClaimOrderResponse> {
    return requestWithFallback<ClaimOrderResponse>(
      '/api/orders/claim',
      { method: 'POST', body: JSON.stringify({ claim_token: claimToken }) },
      () => {
        const result = mutateLocalDataset<ClaimOutcome>((prev) =>
          demoClaimOrder(prev, claimToken, userId ?? getLocalSessionUserId())
        );
        if (result.notice) publishDemoLiveEvent('order.claimed', result.notice.eventId, result.notice.data);
        return result.response;
      }
    );
  },

  /**
   * Booth owner / organizer: undo a (sniped) walk-up claim, reverse the
   * visitor's credit and booth stamp, and get a fresh 15-minute claim token.
   * Also re-issues an expired, never-claimed Claim QR.
   */
  async revokeOrderClaim(orderId: string, actorUserId?: string): Promise<RevokeClaimResponse> {
    return requestWithFallback<RevokeClaimResponse>(
      `/api/orders/${encodeURIComponent(orderId)}/revoke-claim`,
      { method: 'POST' },
      () => {
        const result = mutateLocalDataset((prev) =>
          demoRevokeClaim(prev, orderId, actorUserId ?? getLocalSessionUserId())
        );
        publishDemoLiveEvent('order.claim_revoked', result.eventId, {
          transaction_id: orderId,
          tenant_event_id: result.response.tenant_event.id,
          order_id: orderId,
          booth_id: result.response.tenant_event.id,
        });
        return result.response;
      }
    );
  },
};
