/** Top Supporters of a booth. Each call has a Demo Mode fallback (demoSupporters.ts). */
import { demoCashierLock } from '../cashier/demoCashier';
import { resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { requestWithFallback } from '../../services/api/http';
import { loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import {
  demoBoothSupporters,
  demoPublicSupporters,
  demoSetSupporterPerk,
} from './demoSupporters';
import type {
  BoothSupportersResponse,
  PublicSupportersResponse,
  SupporterPerkResponse,
  SupporterScope,
  UpdateSupporterPerkRequest,
} from './supporterContracts';

/** Twin of supporters_for_viewer() in backend/app/sales/cashier_view.py. */
function forDemoViewer(board: BoothSupportersResponse): BoothSupportersResponse {
  if (!demoCashierLock()) return board;
  return {
    ...board,
    settings: null,
    supporters: board.supporters.map((s) => ({
      ...s,
      total_spend_idr: null,
      transaction_count: null,
      items_count: null,
    })),
  };
}

const supportersPath = (boothId: string) => `/api/booths/${encodeURIComponent(boothId)}/supporters`;

export const supportersApi = {
  /** Seller / organizer: the whole ranked board with perk status. */
  async getBoothSupporters(
    boothId: string,
    scope: SupporterScope,
    userId?: string
  ): Promise<BoothSupportersResponse> {
    return requestWithFallback(`${supportersPath(boothId)}?scope=${scope}`, { method: 'GET' }, () =>
      forDemoViewer(demoBoothSupporters(loadLocalDataset(), boothId, scope, resolveCurrentLocalUserId(userId)))
    );
  },

  /** Any signed-in visitor: only the top N the seller chose to show. */
  async getPublicSupporters(boothId: string, userId?: string): Promise<PublicSupportersResponse> {
    return requestWithFallback(`${supportersPath(boothId)}/public`, { method: 'GET' }, () =>
      demoPublicSupporters(loadLocalDataset(), boothId, resolveCurrentLocalUserId(userId))
    );
  },

  async updateSupporterPerk(
    boothId: string,
    buyerUserId: string,
    scope: SupporterScope,
    change: UpdateSupporterPerkRequest,
    userId?: string
  ): Promise<SupporterPerkResponse> {
    return requestWithFallback(
      `${supportersPath(boothId)}/${encodeURIComponent(buyerUserId)}/perk?scope=${scope}`,
      { method: 'PATCH', body: JSON.stringify(change) },
      () =>
        mutateLocalDataset((prev) =>
          demoSetSupporterPerk(prev, boothId, buyerUserId, scope, change, resolveCurrentLocalUserId(userId))
        )
    );
  },
};
