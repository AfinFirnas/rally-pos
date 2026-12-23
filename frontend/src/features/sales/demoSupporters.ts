/**
 * Demo Mode Top Supporters: mirror of backend/app/sales/supporters.py.
 *
 *   event      this booth's sales at its event
 *   all_time   the sales of every booth of the same brand, at any event
 * Ranked by plain, non-voided Rupiah; ties go to whoever bought first.
 */
import { isOrganizer } from '../identity/roles';
import { ApiHttpError } from '../../services/api/http';
import { createUuid, hydrateUser } from '../../services/api/localStore';
import {
  BOARD_NOT_CHECKED_IN_MESSAGE,
  NOT_A_SUPPORTER_MESSAGE,
  PERK_NOTE_MAX_LENGTH,
  type BoothSupporter,
  type BoothSupportersResponse,
  type PublicSupportersResponse,
  type SupporterPerkResponse,
  type SupporterScope,
  type UpdateSupporterPerkRequest,
} from './supporterContracts';
import type {
  BoothSupporterPerk,
  DemoSeedDataset,
  SupporterBoardVisibility,
  Tenant,
  TenantEvent,
  UserRecord,
} from '../../types/types';

const PUBLIC_BOARD_SIZE = { private: 0, top3: 3, top10: 10 } as const;

interface RankedSupporter {
  rank: number;
  user: UserRecord;
  totalIdr: number;
  transactions: number;
  items: number;
  firstVisitMs: number;
  lastVisitAt: string;
}

function findBooth(ds: DemoSeedDataset, boothId: string): { booth: TenantEvent; brand: Tenant } {
  const booth = ds.tenant_events.find((te) => te.id === boothId);
  const brand = booth && ds.tenants.find((t) => t.id === booth.tenant_id);
  if (!booth || !brand) throw new ApiHttpError('Booth not found.', 404);
  return { booth, brand };
}

function requireBoothOwner(ds: DemoSeedDataset, boothId: string, userId: string): { booth: TenantEvent; brand: Tenant } {
  const found = findBooth(ds, boothId);
  const user = ds.users.find((u) => u.id === userId);
  if (found.brand.owner_user_id !== userId && !(user && isOrganizer(hydrateUser(ds, user)))) {
    throw new ApiHttpError('You do not have permission to manage this booth.', 403);
  }
  return found;
}

function rankSupporters(ds: DemoSeedDataset, booth: TenantEvent, scope: SupporterScope): RankedSupporter[] {
  const boothIds = new Set(
    scope === 'event'
      ? [booth.id]
      : ds.tenant_events.filter((te) => te.tenant_id === booth.tenant_id).map((te) => te.id)
  );
  const userByParticipant = new Map(ds.event_participants.map((p) => [p.id, p.user_id]));
  const usersById = new Map(ds.users.map((u) => [u.id, u]));
  const totals = new Map<string, Omit<RankedSupporter, 'rank'>>();

  for (const tx of ds.transactions) {
    if (tx.status !== 'completed' || tx.participant_id === null || !boothIds.has(tx.tenant_event_id)) continue;
    const user = usersById.get(userByParticipant.get(tx.participant_id) ?? '');
    if (!user) continue;
    const row = totals.get(user.id) ?? {
      user, totalIdr: 0, transactions: 0, items: 0, firstVisitMs: Infinity, lastVisitAt: tx.created_at,
    };
    row.totalIdr += tx.actual_amount_idr;
    row.transactions += 1;
    row.items += tx.items.reduce((sum, item) => sum + item.quantity, 0);
    row.firstVisitMs = Math.min(row.firstVisitMs, Date.parse(tx.created_at));
    if (Date.parse(tx.created_at) > Date.parse(row.lastVisitAt)) row.lastVisitAt = tx.created_at;
    totals.set(user.id, row);
  }
  return [...totals.values()]
    .sort((a, b) => b.totalIdr - a.totalIdr || a.firstVisitMs - b.firstVisitMs || (a.user.id < b.user.id ? -1 : 1))
    .map((row, index) => ({ ...row, rank: index + 1 }));
}

function safeIdentity({ user, rank }: RankedSupporter): Pick<BoothSupporter, 'display_name' | 'avatar_url' | 'is_anonymous'> {
  return user.anonymous_leaderboard
    ? { display_name: `Anonymous Supporter #${rank}`, avatar_url: null, is_anonymous: true }
    : { display_name: user.username, avatar_url: user.avatar_url || null, is_anonymous: false };
}

/** The perk row's event_id: this booth's event, or null for the All-Time board. */
function perkEventId(booth: TenantEvent, scope: SupporterScope): string | null {
  return scope === 'event' ? booth.event_id : null;
}

export function demoBoothSupporters(
  ds: DemoSeedDataset,
  boothId: string,
  scope: SupporterScope,
  userId: string
): BoothSupportersResponse {
  const { booth, brand } = requireBoothOwner(ds, boothId, userId);
  const eventId = perkEventId(booth, scope);
  const perks = new Map(
    ds.booth_supporter_perks
      .filter((p) => p.tenant_id === brand.id && p.event_id === eventId)
      .map((p) => [p.buyer_user_id, p])
  );
  return {
    booth_id: booth.id,
    event_id: booth.event_id,
    scope,
    visibility: brand.supporter_board_visibility ?? 'private',
    supporters: rankSupporters(ds, booth, scope).map((row) => ({
      rank: row.rank,
      user_id: row.user.id,
      ...safeIdentity(row),
      total_spend_idr: row.totalIdr,
      transaction_count: row.transactions,
      items_count: row.items,
      last_visit_at: row.lastVisitAt,
      perk_claimed: perks.get(row.user.id)?.perk_claimed ?? false,
      perk_note: perks.get(row.user.id)?.perk_note ?? null,
    })),
  };
}

export function demoPublicSupporters(ds: DemoSeedDataset, boothId: string, viewerId: string): PublicSupportersResponse {
  const { booth, brand } = findBooth(ds, boothId);
  if (!ds.event_participants.some((p) => p.event_id === booth.event_id && p.user_id === viewerId)) {
    throw new ApiHttpError(BOARD_NOT_CHECKED_IN_MESSAGE, 403);
  }
  const visibility = brand.supporter_board_visibility ?? 'private';
  return {
    visibility,
    supporters: rankSupporters(ds, booth, 'event')
      .slice(0, PUBLIC_BOARD_SIZE[visibility])
      .map((row) => {
        const { display_name, avatar_url } = safeIdentity(row);
        return {
          rank: row.rank,
          display_name,
          avatar_url,
          total_spend_idr: row.totalIdr,
          is_current_user: row.user.id === viewerId,
        };
      }),
  };
}

export function demoSetSupporterVisibility(
  ds: DemoSeedDataset,
  boothId: string,
  visibility: SupporterBoardVisibility,
  userId: string
): DemoSeedDataset {
  const { brand } = requireBoothOwner(ds, boothId, userId);
  return {
    ...ds,
    tenants: ds.tenants.map((t) =>
      t.id === brand.id
        ? { ...t, supporter_board_visibility: visibility, updated_at: new Date().toISOString() }
        : t
    ),
  };
}

export function demoSetSupporterPerk(
  ds: DemoSeedDataset,
  boothId: string,
  buyerUserId: string,
  scope: SupporterScope,
  change: UpdateSupporterPerkRequest,
  userId: string
): { next: DemoSeedDataset; result: SupporterPerkResponse } {
  const { booth, brand } = requireBoothOwner(ds, boothId, userId);
  if (!rankSupporters(ds, booth, scope).some((row) => row.user.id === buyerUserId)) {
    throw new ApiHttpError(NOT_A_SUPPORTER_MESSAGE, 404);
  }
  const eventId = perkEventId(booth, scope);
  const current: BoothSupporterPerk = ds.booth_supporter_perks.find(
    (p) => p.tenant_id === brand.id && p.event_id === eventId && p.buyer_user_id === buyerUserId
  ) ?? {
    id: createUuid(),
    tenant_id: brand.id,
    event_id: eventId,
    buyer_user_id: buyerUserId,
    perk_claimed: false,
    perk_note: null,
    claimed_at: null,
  };
  const claimed = change.perk_claimed ?? current.perk_claimed;
  const note = change.perk_note === undefined
    ? current.perk_note
    : (change.perk_note ?? '').split(/\s+/).filter(Boolean).join(' ') || null;
  if (note && note.length > PERK_NOTE_MAX_LENGTH) {
    throw new ApiHttpError(`Perk note must be at most ${PERK_NOTE_MAX_LENGTH} characters.`, 422);
  }
  const saved: BoothSupporterPerk = {
    ...current,
    perk_claimed: claimed,
    perk_note: note,
    claimed_at: claimed ? current.claimed_at ?? new Date().toISOString() : null,
  };
  return {
    next: {
      ...ds,
      booth_supporter_perks: [...ds.booth_supporter_perks.filter((p) => p.id !== saved.id), saved],
    },
    result: {
      user_id: buyerUserId,
      scope,
      perk_claimed: saved.perk_claimed,
      perk_note: saved.perk_note,
      claimed_at: saved.claimed_at,
    },
  };
}
