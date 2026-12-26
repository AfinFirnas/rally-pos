/**
 * Demo Mode fanmeet page: mirror of backend/app/services/fanmeet_service.py.
 *
 * The board is the same for everybody; who is asking only matters to
 * demoFanmeetStanding().
 */
import { ApiHttpError } from '../../services/api/http';
import { demoFanmeetSettings, findBooth, rankSupporters, requireBoothOwner } from '../sales/demoSupporters';
import { requireOwnBrand } from '../sales/demoBrands';
import type { SupporterScope } from '../sales/supporterContracts';
import {
  FANMEET_BOOTH_NOT_FOUND_MESSAGE,
  type FanmeetBoard,
  type FanmeetSettings,
  type FanmeetSettingsChange,
  type FanmeetStanding,
} from './fanmeetContracts';
import {
  GOAL_LABEL_MAX_LENGTH,
  MAX_RUPIAH_SETTING,
  PUBLIC_BOARD_SIZE,
  publicIdentity,
  resolveTier,
  rupiahToEnterBoard,
  rupiahToOvertake,
  supporterTiersError,
  type BoardStanding,
} from './fanmeetRules';
import type { DemoSeedDataset, Event, Tenant, TenantEvent } from '../../types/types';

function requireBooth(
  ds: DemoSeedDataset,
  eventId: string,
  boothId: string
): { event: Event; booth: TenantEvent; brand: Tenant } {
  const event = ds.events.find((e) => e.id === eventId);
  const booth = ds.tenant_events.find((te) => te.id === boothId && te.event_id === eventId);
  if (!event || !booth || event.status === 'draft') {
    throw new ApiHttpError(FANMEET_BOOTH_NOT_FOUND_MESSAGE, 404);
  }
  return { event, ...findBooth(ds, boothId) };
}

export function demoFanmeetBoard(
  ds: DemoSeedDataset,
  eventId: string,
  boothId: string,
  scope: SupporterScope
): FanmeetBoard {
  const { event, booth, brand } = requireBooth(ds, eventId, boothId);
  const settings = demoFanmeetSettings(brand);
  const visibility = settings.supporter_board_visibility;
  const page: FanmeetBoard = {
    event_id: event.id,
    event_name: event.name,
    event_status: event.status,
    booth_id: booth.id,
    booth_number: booth.booth_number,
    brand_name: brand.brand_name,
    image_url: booth.stamp_image_url || brand.default_stamp_image_url || null,
    scope,
    visibility,
    board_size: PUBLIC_BOARD_SIZE[visibility],
    supporter_count: null,
    goal: null,
    tiers: [],
    supporters: [],
  };
  if (visibility === 'private') return page;

  const ranked = rankSupporters(ds, booth, scope);
  return {
    ...page,
    supporter_count: ranked.length,
    goal: settings.fanmeet_goal && {
      ...settings.fanmeet_goal,
      raised_idr: ranked.reduce((sum, row) => sum + row.totalIdr, 0),
    },
    tiers: settings.supporter_tiers,
    supporters: ranked.slice(0, page.board_size).map((row) => ({
      rank: row.rank,
      ...publicIdentity(row.rank, row.user),
      total_spend_idr: row.totalIdr,
      tier: resolveTier(row.totalIdr, settings.supporter_tiers)?.name ?? null,
    })),
  };
}

export function demoFanmeetStanding(
  ds: DemoSeedDataset,
  eventId: string,
  boothId: string,
  scope: SupporterScope,
  userId: string
): FanmeetStanding {
  const { booth, brand } = requireBooth(ds, eventId, boothId);
  const settings = demoFanmeetSettings(brand);
  const visibility = settings.supporter_board_visibility;
  const boardSize = PUBLIC_BOARD_SIZE[visibility];
  const blank: FanmeetStanding = {
    scope,
    visibility,
    board_size: boardSize,
    rank: null,
    total_spend_idr: null,
    tier: null,
    gap_to_next_rank_idr: null,
    gap_to_board_idr: null,
  };
  if (visibility === 'private') return blank;

  const ranked = rankSupporters(ds, booth, scope);
  const row = ranked.find((r) => r.userId === userId) ?? null;
  const mine: BoardStanding = row ?? { totalIdr: 0, firstPurchaseMs: null, userId };
  const ahead = row && row.rank > 1 ? ranked[row.rank - 2] : null;
  return {
    ...blank,
    rank: row?.rank ?? null,
    total_spend_idr: mine.totalIdr,
    tier: resolveTier(mine.totalIdr, settings.supporter_tiers)?.name ?? null,
    gap_to_next_rank_idr: ahead ? rupiahToOvertake(mine, ahead) : null,
    gap_to_board_idr:
      row && row.rank <= boardSize ? 0 : rupiahToEnterBoard(mine, ranked[boardSize - 1] ?? null),
  };
}

function goalError(goal: NonNullable<FanmeetSettingsChange['fanmeet_goal']>): string | null {
  if (!Number.isSafeInteger(goal.target_idr) || goal.target_idr <= 0 || goal.target_idr > MAX_RUPIAH_SETTING) {
    return 'Enter a goal above Rp 0.';
  }
  if (!goal.label.trim()) return 'Goal label cannot be empty.';
  if (goal.label.trim().length > GOAL_LABEL_MAX_LENGTH) {
    return `Goal label must be at most ${GOAL_LABEL_MAX_LENGTH} characters.`;
  }
  return null;
}

/** Save what was sent; a null goal / tiers means "remove" and "use the defaults". */
function saveSettings(
  ds: DemoSeedDataset,
  brand: Tenant,
  change: FanmeetSettingsChange
): { next: DemoSeedDataset; result: FanmeetSettings } {
  const problem =
    (change.fanmeet_goal && goalError(change.fanmeet_goal)) ||
    (change.supporter_tiers && supporterTiersError(change.supporter_tiers));
  if (problem) throw new ApiHttpError(problem, 422);

  const saved: Tenant = { ...brand, updated_at: new Date().toISOString() };
  if (change.supporter_board_visibility !== undefined) {
    saved.supporter_board_visibility = change.supporter_board_visibility;
  }
  if (change.fanmeet_goal !== undefined) {
    saved.fanmeet_goal_target_idr = change.fanmeet_goal?.target_idr ?? null;
    saved.fanmeet_goal_label = change.fanmeet_goal?.label.trim() ?? null;
  }
  if (change.supporter_tiers !== undefined) {
    saved.supporter_tiers =
      change.supporter_tiers?.map((tier) => ({ ...tier, name: tier.name.trim() })) ?? null;
  }
  return {
    next: { ...ds, tenants: ds.tenants.map((t) => (t.id === brand.id ? saved : t)) },
    result: demoFanmeetSettings(saved),
  };
}

export const demoSaveFanmeetSettings = (
  ds: DemoSeedDataset,
  boothId: string,
  change: FanmeetSettingsChange,
  userId: string
) => saveSettings(ds, requireBoothOwner(ds, boothId, userId).brand, change);

export const demoSaveBrandFanmeetSettings = (
  ds: DemoSeedDataset,
  tenantId: string,
  change: FanmeetSettingsChange,
  userId: string
) => saveSettings(ds, requireOwnBrand(ds, tenantId, userId), change);
