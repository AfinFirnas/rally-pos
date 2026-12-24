// ============================================================================
// DEMO MODE STORAGE MIGRATIONS (mirror backend migrations 001 and 002)
//
// loadLocalDataset() runs them in order: 001 (Phase 1 booths) then 002
// (Phase 2 roles). Each detects its own legacy shape and is a no-op otherwise.
// ============================================================================

// ----------------------------------------------------------------------------
// 001 - PHASE 1 BOOTH MODEL
//
// Older saved Demo Mode datasets (localStorage) used per-event `tenants` rows,
// `transactions.tenant_id` + `item_summary` JSON, and brand fields on users.
// This upgrades them in place to the Phase 1 model:
//   tenants (global brands) + tenant_events (booths, legacy ids reused)
//   tenant_items.tenant_id -> brand, stamps/transactions -> tenant_event_id,
//   item_summary -> immutable receipt lines (transaction.items)
// ============================================================================

import type {
  DemoSeedDataset,
  DigitalTableName,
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
import { CUSTOM_AMOUNT_ITEM_NAME, withTotalBuyers } from '../features/sales/ledgerEngine';
import { buildSystemUserTypes } from '../features/identity/roles';

interface LegacyBoothRow {
  id: string;
  event_id: string;
  user_id: string;
  booth_number: string;
  booth_name: string;
  description?: string;
  stamp_image_url?: string | null;
  event_sales_idr?: number;
  unique_stamps_count?: number;
  is_cold_bounty?: boolean;
  cold_bounty_expires_at?: string | null;
  cold_bounty_multiplier?: number | null;
  is_hidden_bounty?: boolean;
  hidden_bounty_bonus_idr?: number;
  created_at: string;
  updated_at?: string;
}

interface LegacyLine {
  item_id?: unknown;
  item_name?: unknown;
  quantity?: unknown;
  unit_price_idr?: unknown;
}

type LegacyTransaction = Omit<Transaction, 'tenant_event_id' | 'items'> & {
  tenant_id?: string;
  tenant_event_id?: string;
  item_summary?: unknown;
  items?: TransactionItem[];
};

type LegacyStamp = Omit<Stamp, 'tenant_event_id'> & {
  tenant_id?: string | null;
  tenant_event_id?: string | null;
};

/** A pre-Phase-2 user row: role booleans instead of user_role_assignments. */
export type Phase1UserRow = UserRecord & { is_merchant?: boolean; is_admin?: boolean };

type LegacyUser = Phase1UserRow & {
  merchant_brand_name?: string | null;
  merchant_bio?: string | null;
};

/** Phase 1 dataset shape (output of migration 001, input of migration 002). */
export type Phase1Dataset = Omit<
  DemoSeedDataset,
  'users' | 'user_types' | 'user_role_assignments' | 'ticket_uids' | DigitalTableName
> & {
  users: Phase1UserRow[];
  ticket_uids: Array<Omit<TicketUid, 'role_type'> & { role_type: string }>;
};

type LooseDataset = Omit<
  Phase1Dataset,
  'tenants' | 'tenant_events' | 'transactions' | 'stamps' | 'users'
> & {
  tenants?: unknown[];
  tenant_events?: unknown[];
  transactions?: LegacyTransaction[];
  stamps?: LegacyStamp[];
  users: LegacyUser[];
};

/** True for datasets saved before Phase 1 (per-event tenants, no tenant_events). */
export function isLegacyDemoDataset(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const ds = raw as LooseDataset;
  if (Array.isArray(ds.tenant_events)) return false;
  return (
    Array.isArray(ds.tenants) &&
    (ds.tenants.length === 0 ||
      ds.tenants.some((t) => typeof t === 'object' && t !== null && 'event_id' in t))
  );
}

function toWholeNumber(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? Math.round(n) : null;
}

export function migrateLegacyDemoDataset(
  raw: unknown,
  createId: () => string
): Phase1Dataset {
  const ds = raw as LooseDataset;
  const legacyBooths = (ds.tenants ?? []) as LegacyBoothRow[];

  // 1. Brands: one per (owner, case-insensitive name); latest booth wins the profile.
  const brandKey = (b: LegacyBoothRow) => `${b.user_id}::${b.booth_name.trim().toLowerCase()}`;
  const groups = new Map<string, LegacyBoothRow[]>();
  for (const booth of legacyBooths) {
    const key = brandKey(booth);
    groups.set(key, [...(groups.get(key) ?? []), booth]);
  }
  const brandIdByKey = new Map<string, string>();
  const tenants: Tenant[] = [];
  for (const [key, booths] of groups) {
    const byRecency = [...booths].sort(
      (a, b) =>
        Date.parse(b.updated_at ?? b.created_at) - Date.parse(a.updated_at ?? a.created_at)
    );
    const latest = byRecency[0];
    const id = createId();
    brandIdByKey.set(key, id);
    tenants.push({
      id,
      owner_user_id: latest.user_id,
      brand_name: latest.booth_name.trim(),
      description: latest.description ?? '',
      default_stamp_image_url: latest.stamp_image_url?.trim() || null,
      created_at: booths.reduce(
        (min, b) => (Date.parse(b.created_at) < Date.parse(min) ? b.created_at : min),
        latest.created_at
      ),
      updated_at: latest.updated_at ?? latest.created_at,
    });
  }

  // Profile-only merchants keep their brand; bios fill empty brand descriptions.
  for (const user of ds.users) {
    const name = user.merchant_brand_name?.trim();
    const bio = user.merchant_bio?.trim();
    const owned = tenants.filter((t) => t.owner_user_id === user.id);
    if (name && owned.length === 0) {
      tenants.push({
        id: createId(),
        owner_user_id: user.id,
        brand_name: name,
        description: bio ?? '',
        default_stamp_image_url: null,
        created_at: user.created_at,
        updated_at: user.updated_at,
      });
    } else if (bio) {
      for (const brand of owned) {
        if (!brand.description && (!name || name.toLowerCase() === brand.brand_name.toLowerCase())) {
          brand.description = bio;
        }
      }
    }
  }

  // 2. Booths keep their legacy ids so transactions/stamps map 1:1.
  const brandIdByBooth = new Map<string, string>();
  const tenantEventsBase = legacyBooths.map((b): Omit<TenantEvent, 'total_buyers'> => {
    const tenantId = brandIdByKey.get(brandKey(b)) as string;
    brandIdByBooth.set(b.id, tenantId);
    const brand = tenants.find((t) => t.id === tenantId);
    const art = b.stamp_image_url?.trim() || null;
    return {
      id: b.id,
      tenant_id: tenantId,
      event_id: b.event_id,
      booth_number: b.booth_number.trim(),
      stamp_image_url: art !== (brand?.default_stamp_image_url ?? null) ? art : null,
      event_sales_idr: b.event_sales_idr ?? 0,
      unique_stamps_count: b.unique_stamps_count ?? 0,
      is_cold_bounty: Boolean(b.is_cold_bounty),
      cold_bounty_expires_at: b.cold_bounty_expires_at ?? null,
      cold_bounty_multiplier: b.cold_bounty_multiplier ?? null,
      is_hidden_bounty: Boolean(b.is_hidden_bounty),
      hidden_bounty_bonus_idr: b.hidden_bounty_bonus_idr ?? 0,
      created_at: b.created_at,
      updated_at: b.updated_at ?? b.created_at,
    };
  });

  // 3. Menus become global per brand.
  const tenantItems: TenantItem[] = (ds.tenant_items ?? []).map((item) => ({
    ...item,
    tenant_id: brandIdByBooth.get(item.tenant_id) ?? item.tenant_id,
  }));

  // 4. Stamps & transactions point at booths; item_summary -> receipt lines.
  const stamps: Stamp[] = (ds.stamps ?? []).map(({ tenant_id, tenant_event_id, ...s }) => ({
    ...s,
    tenant_event_id: tenant_event_id ?? tenant_id ?? null,
  }));

  const transactions: Transaction[] = (ds.transactions ?? []).map((legacy) => {
    const { tenant_id, item_summary, items, ...tx } = legacy;
    const tenantEventId = legacy.tenant_event_id ?? tenant_id ?? '';
    if (Array.isArray(items)) {
      return { ...tx, tenant_event_id: tenantEventId, items };
    }
    const brandId = brandIdByBooth.get(tenantEventId);
    const menu = tenantItems.filter((i) => i.tenant_id === brandId);
    const lines = (Array.isArray(item_summary) ? item_summary : [])
      .filter((line): line is LegacyLine => typeof line === 'object' && line !== null)
      .map((line, index): TransactionItem => {
        const name = typeof line.item_name === 'string' && line.item_name.trim()
          ? line.item_name.trim()
          : 'Item';
        const unit = Math.max(toWholeNumber(line.unit_price_idr) ?? 0, 0);
        const qty = Math.max(toWholeNumber(line.quantity) ?? 1, 1);
        const byId = menu.find((i) => i.id === line.item_id);
        const byName = menu.filter((i) => i.item_name.trim().toLowerCase() === name.toLowerCase());
        return {
          id: `${tx.id}-line-${index + 1}`,
          transaction_id: tx.id,
          tenant_item_id: byId?.id ?? (byName.length === 1 ? byName[0].id : null),
          item_name_snapshot: name,
          unit_price_idr: unit,
          quantity: qty,
          subtotal_idr: unit * qty,
          created_at: tx.created_at,
        };
      });
    if (lines.length === 0) {
      lines.push({
        id: `${tx.id}-line-1`,
        transaction_id: tx.id,
        tenant_item_id: null,
        item_name_snapshot: CUSTOM_AMOUNT_ITEM_NAME,
        unit_price_idr: tx.actual_amount_idr,
        quantity: 1,
        subtotal_idr: tx.actual_amount_idr,
        created_at: tx.created_at,
      });
    }
    return { ...tx, tenant_event_id: tenantEventId, items: lines };
  });

  const users: Phase1UserRow[] = ds.users.map(
    ({ merchant_brand_name: _brand, merchant_bio: _bio, ...user }) => user
  );

  return {
    users,
    events: ds.events ?? [],
    ticket_uids: ds.ticket_uids ?? [],
    event_participants: ds.event_participants ?? [],
    tenants,
    tenant_events: withTotalBuyers(tenantEventsBase, transactions),
    tenant_items: tenantItems,
    stamps,
    transactions,
    booth_supporter_perks: ds.booth_supporter_perks ?? [],
    event_chat_messages: ds.event_chat_messages ?? [],
  };
}

// ----------------------------------------------------------------------------
// 002 - PHASE 2 ROLE MODEL
//
//   users.is_merchant / is_admin -> user_role_assignments (merchant / organizer)
//   every user                   -> global 'buyer' assignment
//   ticket_uids.role_type        -> user_types.code ('seller' -> 'merchant', ...)
// ----------------------------------------------------------------------------

/** Same legacy spellings migration 002 maps (lower-cased, trimmed). */
const LEGACY_TICKET_ROLE_MAP: Readonly<Record<string, UserTypeCode>> = {
  buyer: 'buyer',
  attendee: 'buyer',
  visitor: 'buyer',
  guest: 'buyer',
  merchant: 'merchant',
  seller: 'merchant',
  vendor: 'merchant',
  booth: 'merchant',
  tenant: 'merchant',
  organizer: 'organizer',
  organiser: 'organizer',
  admin: 'organizer',
  staff: 'staff',
  crew: 'staff',
};

/** Maps a legacy ticket role spelling to a user type code, or null if unknown. */
export function normalizeTicketRole(value: unknown): UserTypeCode | null {
  if (typeof value !== 'string') return null;
  return LEGACY_TICKET_ROLE_MAP[value.trim().toLowerCase()] ?? null;
}

/** True for datasets saved before Phase 2 (no user_role_assignments table). */
export function isPrePhase2DemoDataset(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const ds = raw as Partial<DemoSeedDataset>;
  return Array.isArray(ds.users) && !Array.isArray(ds.user_role_assignments);
}

export function migratePhase2DemoDataset(
  raw: Phase1Dataset,
  createId: () => string,
  nowIso: string = new Date().toISOString()
): Omit<DemoSeedDataset, DigitalTableName> {
  const assignments: UserRoleAssignment[] = [];
  const grant = (user: Phase1UserRow, code: UserTypeCode) =>
    assignments.push({
      id: createId(),
      user_id: user.id,
      user_type_code: code,
      event_id: null,
      granted_by_user_id: null,
      created_at: user.created_at,
    });

  const users: UserRecord[] = raw.users.map(({ is_merchant, is_admin, ...user }) => {
    grant(user, 'buyer');
    if (is_merchant) grant(user, 'merchant');
    if (is_admin) grant(user, 'organizer');
    // Demo Mode never had the CHECK constraint; never keep an unbacked merchant view.
    return is_merchant ? user : { ...user, active_view_mode: 'buyer' };
  });

  // Unknown spellings cannot abort a browser load like they abort migration
  // 002, so they fall back to the least-privileged role instead.
  const ticket_uids: TicketUid[] = raw.ticket_uids.map((t) => ({
    ...t,
    role_type: normalizeTicketRole(t.role_type) ?? 'buyer',
  }));

  return {
    ...raw,
    users,
    ticket_uids,
    user_types: buildSystemUserTypes(nowIso),
    user_role_assignments: assignments,
  };
}
