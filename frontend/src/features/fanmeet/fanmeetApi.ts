/** The fanmeet page and its settings. Each call has a Demo Mode fallback (demoFanmeet.ts). */
import { resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { requestWithFallback } from '../../services/api/http';
import { loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import type { SupporterScope } from '../sales/supporterContracts';
import { demoFanmeetBoard, demoFanmeetStanding, demoSaveFanmeetSettings } from './demoFanmeet';
import {
  fanmeetPath,
  type FanmeetBoard,
  type FanmeetSettings,
  type FanmeetSettingsChange,
  type FanmeetStanding,
} from './fanmeetContracts';

export const fanmeetApi = {
  /**
   * Public: works signed out too. The API sends an ETag, so the browser
   * revalidates with If-None-Match and an unchanged board costs an empty 304.
   */
  async getFanmeetBoard(eventId: string, boothId: string, scope: SupporterScope): Promise<FanmeetBoard> {
    return requestWithFallback(`/api${fanmeetPath(eventId, boothId)}?scope=${scope}`, { method: 'GET' }, () =>
      demoFanmeetBoard(loadLocalDataset(), eventId, boothId, scope)
    );
  },

  /** Signed-in visitor: their own rank, total and gaps on this board. */
  async getFanmeetStanding(
    eventId: string,
    boothId: string,
    scope: SupporterScope,
    userId?: string
  ): Promise<FanmeetStanding> {
    return requestWithFallback(`/api${fanmeetPath(eventId, boothId)}/me?scope=${scope}`, { method: 'GET' }, () =>
      demoFanmeetStanding(loadLocalDataset(), eventId, boothId, scope, resolveCurrentLocalUserId(userId))
    );
  },

  /** Seller / organizer: visibility, milestone goal and supporter tiers of the booth's brand. */
  async updateFanmeetSettings(
    boothId: string,
    change: FanmeetSettingsChange,
    userId?: string
  ): Promise<FanmeetSettings> {
    return requestWithFallback(
      `/api/booths/${encodeURIComponent(boothId)}/supporters/settings`,
      { method: 'PATCH', body: JSON.stringify(change) },
      () =>
        mutateLocalDataset((prev) =>
          demoSaveFanmeetSettings(prev, boothId, change, resolveCurrentLocalUserId(userId))
        )
    );
  },
};
