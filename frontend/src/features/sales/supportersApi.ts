/** Top Supporters of a booth. Each call has a Demo Mode fallback (demoSupporters.ts). */
import { resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { requestWithFallback } from '../../services/api/http';
import { loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import {
  demoBoothSupporters,
  demoPublicSupporters,
  demoSetSupporterPerk,
  demoSetSupporterVisibility,
} from './demoSupporters';
import type {
  BoothSupportersResponse,
  PublicSupportersResponse,
  SupporterPerkResponse,
  SupporterScope,
  UpdateSupporterPerkRequest,
} from './supporterContracts';
import type { SupporterBoardVisibility } from '../../types/types';

const supportersPath = (boothId: string) => `/api/booths/${encodeURIComponent(boothId)}/supporters`;

export const supportersApi = {
  /** Seller / organizer: the whole ranked board with perk status. */
  async getBoothSupporters(
    boothId: string,
    scope: SupporterScope,
    userId?: string
  ): Promise<BoothSupportersResponse> {
    return requestWithFallback(`${supportersPath(boothId)}?scope=${scope}`, { method: 'GET' }, () =>
      demoBoothSupporters(loadLocalDataset(), boothId, scope, resolveCurrentLocalUserId(userId))
    );
  },

  /** Checked-in visitor: only the top N the seller chose to show. */
  async getPublicSupporters(boothId: string, userId?: string): Promise<PublicSupportersResponse> {
    return requestWithFallback(`${supportersPath(boothId)}/public`, { method: 'GET' }, () =>
      demoPublicSupporters(loadLocalDataset(), boothId, resolveCurrentLocalUserId(userId))
    );
  },

  async updateSupporterVisibility(
    boothId: string,
    visibility: SupporterBoardVisibility,
    userId?: string
  ): Promise<{ supporter_board_visibility: SupporterBoardVisibility }> {
    return requestWithFallback(
      `${supportersPath(boothId)}/settings`,
      { method: 'PATCH', body: JSON.stringify({ supporter_board_visibility: visibility }) },
      () =>
        mutateLocalDataset((prev) => ({
          next: demoSetSupporterVisibility(prev, boothId, visibility, resolveCurrentLocalUserId(userId)),
          result: { supporter_board_visibility: visibility },
        }))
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
