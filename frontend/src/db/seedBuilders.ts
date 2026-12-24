import { buildSystemUserTypes } from '../features/identity/roles';
import { CUSTOM_AMOUNT_ITEM_NAME, withTotalBuyers } from '../features/sales/ledgerEngine';
import type {
  BoothSupporterPerk,
  DemoSeedDataset,
  DigitalTableName,
  Event,
  EventChatMessage,
  EventParticipant,
  Stamp,
  Tenant,
  TenantEvent,
  TenantItem,
  TicketUid,
  Transaction,
  TransactionItem,
  UserRecord,
  UserRoleAssignment,
  UserTypeCode,
} from '../types/types';

export interface ParticipantBlueprint {
  id: string;
  event_id: string;
  user_id: string;
  qr_code: string;
  streak_expires_at: string | null;
  created_at: string;
}

export interface TenantBlueprint {
  id: string;
  event_id: string;
  user_id: string;
  booth_number: string;
  booth_name: string;
  description: string;
  stamp_image_url: string;
  is_cold_bounty: boolean;
  cold_bounty_expires_at: string | null;
  cold_bounty_multiplier: number;
  is_hidden_bounty: boolean;
  hidden_bounty_bonus_idr: number;
  created_at: string;
}

export interface SeedProfile {
  id: string;
  email: string;
  username: string;
  badges: string[];
}

export interface SeedTxLineSummary {
  item_name: string;
  quantity: number;
  unit_price_idr: number;
}

export interface SeedTxBlueprint extends Omit<Transaction, 'tenant_event_id' | 'items'> {
  tenant_id: string;
  item_summary: SeedTxLineSummary[] | null;
}

export interface SeedTxShorthand {
  seq: number;
  clientTxId: string;
  eventId: string;
  participantId: string;
  tenantId: string;
  actual: number;
  leaderboard?: number;
  multiplier?: number;
  hiddenBounty?: boolean;
  hiddenBountyBonus?: number;
  status?: Transaction['status'];
  isFlagged?: boolean;
  flagReason?: string | null;
  items?: SeedTxLineSummary[] | null;
  voidedAt?: string | null;
  voidedByUserId?: string | null;
  createdAt: string;
}

export const makePrefixedUuid = (prefix: string, index: number): string =>
  `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;

export function makeStampSvgDataUri(
  label: string,
  bgHex: string,
  accentHex: string,
  emoji: string
): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" rx="22" fill="${bgHex}"/><circle cx="60" cy="54" r="34" fill="${accentHex}" opacity="0.22"/><circle cx="60" cy="54" r="28" fill="none" stroke="${accentHex}" stroke-width="4" stroke-dasharray="6 4"/><text x="60" y="64" font-size="34" text-anchor="middle" dominant-baseline="middle">${emoji}</text><text x="60" y="103" font-family="system-ui,sans-serif" font-weight="800" font-size="11" fill="#ffffff" text-anchor="middle">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function makeSeedTx(input: SeedTxShorthand): SeedTxBlueprint {
  return {
    id: makePrefixedUuid('60000000', input.seq),
    client_tx_id: input.clientTxId,
    event_id: input.eventId,
    participant_id: input.participantId,
    tenant_id: input.tenantId,
    actual_amount_idr: input.actual,
    leaderboard_amount_idr: input.leaderboard ?? input.actual,
    multiplier_applied: input.multiplier ?? 1.0,
    hit_hidden_bounty: input.hiddenBounty ?? false,
    hidden_bounty_bonus_idr: input.hiddenBountyBonus ?? 0,
    status: input.status ?? 'completed',
    is_flagged: input.isFlagged ?? false,
    flag_reason: input.flagReason ?? null,
    item_summary: input.items ?? null,
    voided_at: input.voidedAt ?? null,
    voided_by_user_id: input.voidedByUserId ?? null,
    created_at: input.createdAt,
  };
}

const makeTxItemId = (txIndex: number, line: number): string =>
  `61000000-0000-4000-8000-${String(txIndex).padStart(8, '0')}${String(line).padStart(4, '0')}`;

function buildSeedTenants(
  brandIdByOwner: ReadonlyMap<string, string>,
  tenantBlueprints: readonly TenantBlueprint[],
  qrisByBrand: ReadonlyMap<string, string>,
  fanmeetByBrand: ReadonlyMap<string, SeedFanmeet>,
  organizerBrand: Tenant
): Tenant[] {
  const boothsByOwner = new Map<string, TenantBlueprint[]>();
  for (const tb of tenantBlueprints) {
    const list = boothsByOwner.get(tb.user_id);
    if (list) list.push(tb);
    else boothsByOwner.set(tb.user_id, [tb]);
  }

  const merchantBrands = [...brandIdByOwner.entries()].map(([ownerId, id]): Tenant => {
    const booths = [...(boothsByOwner.get(ownerId) ?? [])].sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
    );
    const latest = booths[booths.length - 1];
    return {
      id,
      owner_user_id: ownerId,
      brand_name: latest.booth_name,
      description: latest.description,
      default_stamp_image_url: latest.stamp_image_url || null,
      qris_payload: qrisByBrand.get(id) ?? null,
      supporter_board_visibility: 'private',
      ...fanmeetByBrand.get(id),
      created_at: booths[0].created_at,
      updated_at: latest.created_at,
    };
  });

  return [...merchantBrands, organizerBrand];
}

function buildSeedTransactions(
  txBlueprints: readonly SeedTxBlueprint[],
  brandIdByBooth: ReadonlyMap<string, string>,
  tenantItems: readonly TenantItem[]
): Transaction[] {
  const itemByBrandAndName = new Map<string, string>(
    tenantItems.map((item) => [`${item.tenant_id}::${item.item_name.toLowerCase()}`, item.id])
  );

  return txBlueprints.map((blueprint, index) => {
    const { tenant_id, item_summary, ...tx } = blueprint;
    const brandId = brandIdByBooth.get(tenant_id);
    if (!brandId) throw new Error(`Unknown seed booth ${tenant_id}`);

    const lines = (item_summary ?? []).map((line) => ({
      tenant_item_id: itemByBrandAndName.get(`${brandId}::${line.item_name.toLowerCase()}`) ?? null,
      item_name: line.item_name,
      unit_price_idr: line.unit_price_idr,
      quantity: line.quantity,
    }));

    const remainder =
      blueprint.actual_amount_idr -
      lines.reduce((sum, l) => sum + l.unit_price_idr * l.quantity, 0);
    if (remainder > 0) {
      lines.push({
        tenant_item_id: null,
        item_name: CUSTOM_AMOUNT_ITEM_NAME,
        unit_price_idr: remainder,
        quantity: 1,
      });
    }

    const items: TransactionItem[] = lines.map((line, lineIndex) => ({
      id: makeTxItemId(index + 1, lineIndex + 1),
      transaction_id: blueprint.id,
      tenant_item_id: line.tenant_item_id,
      item_name_snapshot: line.item_name,
      unit_price_idr: line.unit_price_idr,
      quantity: line.quantity,
      subtotal_idr: line.unit_price_idr * line.quantity,
      created_at: blueprint.created_at,
    }));

    return { ...tx, tenant_event_id: tenant_id, items };
  });
}

function buildSeedStamps(
  events: readonly Event[],
  participantBlueprints: readonly ParticipantBlueprint[],
  transactions: readonly Transaction[]
): Stamp[] {
  const eventMinSpend = new Map(events.map((evt) => [evt.id, evt.min_stamp_spend_idr]));
  const stamps: Stamp[] = [];
  let seq = 1;

  for (const bp of participantBlueprints) {
    stamps.push({
      id: makePrefixedUuid('70000000', seq++),
      event_id: bp.event_id,
      participant_id: bp.id,
      tenant_event_id: null,
      stamp_type: 'checkin',
      unlocked_at: bp.created_at,
    });
  }

  const seenBoothStamps = new Set<string>();
  for (const tx of transactions) {
    if (tx.status !== 'completed' || tx.participant_id === null) continue;
    const minSpend = eventMinSpend.get(tx.event_id) ?? 20000;
    if (tx.actual_amount_idr < minSpend) continue;

    const key = `${tx.participant_id}::${tx.tenant_event_id}`;
    if (seenBoothStamps.has(key)) continue;
    seenBoothStamps.add(key);

    stamps.push({
      id: makePrefixedUuid('70000000', seq++),
      event_id: tx.event_id,
      participant_id: tx.participant_id,
      tenant_event_id: tx.tenant_event_id,
      stamp_type: 'booth',
      unlocked_at: tx.created_at,
    });
  }

  return stamps;
}

/** A brand's fanmeet page settings; brands without an entry keep it private. */
export type SeedFanmeet = Pick<
  Tenant,
  'supporter_board_visibility' | 'fanmeet_goal_target_idr' | 'fanmeet_goal_label' | 'supporter_tiers'
>;

export interface SeedAssemblyInput {
  events: Event[];
  participantBlueprints: readonly ParticipantBlueprint[];
  tenantBlueprints: readonly TenantBlueprint[];
  brandIdByOwner: ReadonlyMap<string, string>;
  qrisByBrand: ReadonlyMap<string, string>;
  fanmeetByBrand: ReadonlyMap<string, SeedFanmeet>;
  supporterPerks: BoothSupporterPerk[];
  organizerBrand: Tenant;
  itemBlueprints: readonly TenantItem[];
  txBlueprints: readonly SeedTxBlueprint[];
  adminUser: UserRecord;
  merchantProfiles: readonly SeedProfile[];
  buyerProfiles: readonly SeedProfile[];
  merchantCreatedAt: string;
  buyerCreatedAt: string;
  profileUpdatedAt: string;
  rolesGrantedAt: string;
  ticketUids: TicketUid[];
  chatMessages: EventChatMessage[];
}

/** Everything but the photo packs, which seedPhotoPacks.ts adds. */
export function buildDemoSeedDataset(
  input: SeedAssemblyInput
): Omit<DemoSeedDataset, DigitalTableName> {
  const brandIdByBooth = new Map<string, string>(
    input.tenantBlueprints.map((tb) => {
      const id = input.brandIdByOwner.get(tb.user_id);
      if (!id) throw new Error(`Seed booth ${tb.id} has no brand for owner ${tb.user_id}`);
      return [tb.id, id];
    })
  );

  const tenants = buildSeedTenants(
    input.brandIdByOwner,
    input.tenantBlueprints,
    input.qrisByBrand,
    input.fanmeetByBrand,
    input.organizerBrand
  );

  const tenantItems: TenantItem[] = input.itemBlueprints.map((item) => {
    const brandId = brandIdByBooth.get(item.tenant_id);
    if (!brandId) throw new Error(`Unknown seed booth ${item.tenant_id}`);
    return { ...item, tenant_id: brandId };
  });

  const transactions = buildSeedTransactions(input.txBlueprints, brandIdByBooth, tenantItems);
  const stamps = buildSeedStamps(input.events, input.participantBlueprints, transactions);

  const participantActual = new Map<string, number>();
  const participantLeaderboard = new Map<string, number>();
  const boothSales = new Map<string, number>();
  const boothStamps = new Map<string, number>();

  for (const tx of transactions) {
    if (tx.status !== 'completed') continue;
    if (tx.participant_id !== null) {
      participantActual.set(
        tx.participant_id,
        (participantActual.get(tx.participant_id) ?? 0) + tx.actual_amount_idr
      );
      participantLeaderboard.set(
        tx.participant_id,
        (participantLeaderboard.get(tx.participant_id) ?? 0) + tx.leaderboard_amount_idr
      );
    }
    boothSales.set(
      tx.tenant_event_id,
      (boothSales.get(tx.tenant_event_id) ?? 0) + tx.actual_amount_idr
    );
  }

  for (const s of stamps) {
    if (s.stamp_type === 'booth' && s.tenant_event_id) {
      boothStamps.set(s.tenant_event_id, (boothStamps.get(s.tenant_event_id) ?? 0) + 1);
    }
  }

  const participants: EventParticipant[] = input.participantBlueprints.map((bp) => ({
    id: bp.id,
    event_id: bp.event_id,
    user_id: bp.user_id,
    qr_code: bp.qr_code,
    actual_spent_idr: participantActual.get(bp.id) ?? 0,
    leaderboard_idr: participantLeaderboard.get(bp.id) ?? 0,
    streak_expires_at: bp.streak_expires_at,
    created_at: bp.created_at,
    updated_at: bp.created_at,
  }));

  const tenantEvents: TenantEvent[] = withTotalBuyers(
    input.tenantBlueprints.map((tb) => ({
      id: tb.id,
      tenant_id: brandIdByBooth.get(tb.id)!,
      event_id: tb.event_id,
      booth_number: tb.booth_number,
      stamp_image_url: null,
      event_sales_idr: boothSales.get(tb.id) ?? 0,
      unique_stamps_count: boothStamps.get(tb.id) ?? 0,
      is_cold_bounty: tb.is_cold_bounty,
      cold_bounty_expires_at: tb.cold_bounty_expires_at,
      cold_bounty_multiplier: tb.cold_bounty_multiplier,
      is_hidden_bounty: tb.is_hidden_bounty,
      hidden_bounty_bonus_idr: tb.hidden_bounty_bonus_idr,
      created_at: tb.created_at,
      updated_at: tb.created_at,
    })),
    transactions
  );

  const userLifetimeActual = new Map<string, number>();
  const userLifetimeSales = new Map<string, number>();
  const userEvents = new Map<string, Set<string>>();

  const trackUserEvent = (userId: string, eventId: string) => {
    let set = userEvents.get(userId);
    if (!set) {
      set = new Set<string>();
      userEvents.set(userId, set);
    }
    set.add(eventId);
  };

  for (const p of participants) {
    userLifetimeActual.set(p.user_id, (userLifetimeActual.get(p.user_id) ?? 0) + p.actual_spent_idr);
    trackUserEvent(p.user_id, p.event_id);
  }

  const brandOwnerById = new Map(tenants.map((t) => [t.id, t.owner_user_id]));
  for (const te of tenantEvents) {
    const ownerId = brandOwnerById.get(te.tenant_id) ?? '';
    userLifetimeSales.set(ownerId, (userLifetimeSales.get(ownerId) ?? 0) + te.event_sales_idr);
    trackUserEvent(ownerId, te.event_id);
  }

  const users: UserRecord[] = [
    input.adminUser,
    ...input.merchantProfiles.map((m): UserRecord => ({
      id: m.id,
      email: m.email,
      username: m.username,
      password_hash: 'DEMO_HASH_MERCHANT',
      active_view_mode: 'merchant',
      lifetime_actual_spent_idr: userLifetimeActual.get(m.id) ?? 0,
      lifetime_sales_idr: userLifetimeSales.get(m.id) ?? 0,
      events_count: userEvents.get(m.id)?.size ?? 1,
      earned_badges: m.badges,
      created_at: input.merchantCreatedAt,
      updated_at: input.profileUpdatedAt,
    })),
    ...input.buyerProfiles.map((b): UserRecord => ({
      id: b.id,
      email: b.email,
      username: b.username,
      password_hash: 'DEMO_HASH_BUYER',
      active_view_mode: 'buyer',
      lifetime_actual_spent_idr: userLifetimeActual.get(b.id) ?? 0,
      lifetime_sales_idr: 0,
      events_count: userEvents.get(b.id)?.size ?? 1,
      earned_badges: b.badges,
      created_at: input.buyerCreatedAt,
      updated_at: input.profileUpdatedAt,
    })),
  ];

  const roleCodesByUser = new Map<string, UserTypeCode[]>([
    [input.adminUser.id, ['buyer', 'merchant', 'organizer']],
    ...input.merchantProfiles.map((m): [string, UserTypeCode[]] => [m.id, ['buyer', 'merchant']]),
    ...input.buyerProfiles.map((b): [string, UserTypeCode[]] => [b.id, ['buyer']]),
  ]);

  const roleAssignments: UserRoleAssignment[] = users
    .flatMap((u) => (roleCodesByUser.get(u.id) ?? []).map((code) => ({ userId: u.id, code })))
    .map(({ userId, code }, index) => ({
      id: makePrefixedUuid('a0000000', index + 1),
      user_id: userId,
      user_type_code: code,
      event_id: null,
      granted_by_user_id: null,
      created_at: input.rolesGrantedAt,
    }));

  return {
    users,
    user_types: buildSystemUserTypes(input.rolesGrantedAt),
    user_role_assignments: roleAssignments,
    events: input.events,
    booth_supporter_perks: input.supporterPerks,
    ticket_uids: input.ticketUids,
    event_participants: participants,
    tenants,
    tenant_events: tenantEvents,
    tenant_items: tenantItems,
    stamps,
    transactions,
    event_chat_messages: input.chatMessages,
  };
}