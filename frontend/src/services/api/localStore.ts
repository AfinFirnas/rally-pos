// ============================================================================
// Demo Mode store: full dataset persisted in localStorage (or memory in Node).
// Used as the local fallback for API calls (see http.ts).
// ============================================================================

import { DEMO_SEED_DATA } from '../../db/seed';
import { withDemoPhotoPacks } from '../../db/seedPhotoPacks';
import { toApiUser, toUserRecord } from '../../features/identity/roles';
import { withTotalBuyers } from '../../features/sales/ledgerEngine';
import {
  isLegacyDemoDataset,
  isPrePhase2DemoDataset,
  migrateLegacyDemoDataset,
  migratePhase2DemoDataset,
  type Phase1Dataset,
} from '../../lib/demoMigration';
import {
  DEFAULT_MEETUP_LOCATIONS,
  type ClientDataset,
  type DemoSeedDataset,
  type DigitalTableName,
  type Event,
  type Tenant,
  type Transaction,
  type User,
  type UserRecord,
} from '../../types/types';

export const DEMO_STORE_KEY = 'rallypos_demo_dataset_v1';

const SCHEDULE_KEYS = ['start_date', 'end_date', 'event_time', 'venue_location'] as const;
const SEED_EVENT_BY_ID = new Map(DEMO_SEED_DATA.events.map((event) => [event.id, event]));
const SEED_TENANT_BY_ID = new Map(DEMO_SEED_DATA.tenants.map((tenant) => [tenant.id, tenant]));

let memoryDatasetCache: DemoSeedDataset | null = null;

export function createUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function cloneSeedDataset(): DemoSeedDataset {
  return JSON.parse(JSON.stringify(DEMO_SEED_DATA)) as DemoSeedDataset;
}

/** What localStorage may hold: stores saved before Phase 17b have no photo pack tables. */
type StoredDataset = Omit<DemoSeedDataset, DigitalTableName> & Partial<Pick<DemoSeedDataset, DigitalTableName>>;

const hasPhotoPackTables = (ds: StoredDataset): ds is DemoSeedDataset => Array.isArray(ds.digital_albums);

function hasRequiredDatasetCollections(parsed: Partial<DemoSeedDataset>): boolean {
  return (
    Array.isArray(parsed.users) &&
    Array.isArray(parsed.events) &&
    Array.isArray(parsed.tenants) &&
    Array.isArray(parsed.tenant_events) &&
    Array.isArray(parsed.user_types) &&
    Array.isArray(parsed.user_role_assignments)
  );
}

function resetToFreshSeed(): DemoSeedDataset {
  const fresh = cloneSeedDataset();
  memoryDatasetCache = fresh;
  return fresh;
}

export function loadLocalDataset(): DemoSeedDataset {
  if (typeof window === 'undefined') {
    return memoryDatasetCache ?? resetToFreshSeed();
  }

  try {
    const raw = window.localStorage.getItem(DEMO_STORE_KEY);
    if (!raw) return resetToFreshSeed();

    let parsed = JSON.parse(raw) as StoredDataset;
    let migrated = false;

    if (isLegacyDemoDataset(parsed)) {
      parsed = migrateLegacyDemoDataset(parsed, createUuid) as unknown as StoredDataset;
      migrated = true;
    }
    if (isPrePhase2DemoDataset(parsed)) {
      parsed = migratePhase2DemoDataset(parsed as unknown as Phase1Dataset, createUuid);
      migrated = true;
    }
    if (!hasRequiredDatasetCollections(parsed)) {
      return resetToFreshSeed();
    }

    const transactions = (parsed.transactions ?? []).map(normalizeTransaction);
    const current: StoredDataset = {
      ...parsed,
      events: parsed.events.map((e) =>
        normalizeEventMeetupLocations(backfillDemoCheckInMode(backfillDemoEventSchedule(e)))
      ),
      transactions,
      tenants: parsed.tenants.map(backfillDemoFanmeet),
      // Demo points are always recomputed from the sales (scoring.ts); drop any
      // server total that was saved while the backend was reachable.
      event_participants: parsed.event_participants.map(({ leaderboard_points: _server, ...p }) => p),
      tenant_events: withTotalBuyers(parsed.tenant_events, transactions),
      booth_supporter_perks: parsed.booth_supporter_perks ?? cloneSeedDataset().booth_supporter_perks,
    };
    // Demo stores saved before Phase 17b get the sample photo packs once.
    const normalized = hasPhotoPackTables(current) ? current : withDemoPhotoPacks(current);
    if (normalized !== current) migrated = true;

    if (migrated) saveLocalDataset(normalized);
    memoryDatasetCache = normalized;
    return normalized;
  } catch {
    return resetToFreshSeed();
  }
}

export function saveLocalDataset(dataset: DemoSeedDataset): void {
  memoryDatasetCache = dataset;
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEMO_STORE_KEY, JSON.stringify(dataset));
  } catch {
    // Ignore storage quota exceptions
  }
}

/** The Demo Mode store as the UI sees it: users hydrated with roles, claim secrets stripped. */
export function toClientDataset(dataset: DemoSeedDataset): ClientDataset {
  const {
    user_types: _types,
    user_role_assignments: assignments,
    booth_supporter_perks: _perks,
    digital_albums: _albums,
    digital_album_photos: _photos,
    digital_entitlements: _entitlements,
    brand_storage_quotas: _quotas,
    ...rest
  } = dataset;
  return {
    ...rest,
    transactions: dataset.transactions.map((tx) => (tx.claim_token ? withoutClaimToken(tx) : tx)),
    users: dataset.users.map((u) => toApiUser(u, assignments)),
  };
}

export function loadClientDataset(): ClientDataset {
  return toClientDataset(loadLocalDataset());
}

/**
 * Persist UI state to the Demo Mode store while preserving server-private
 * claim tokens, role assignments, supporter perks and photo packs.
 */
export function saveClientDataset(dataset: ClientDataset): void {
  const stored = loadLocalDataset();
  const storedTokens = new Map(
    stored.transactions.filter((tx) => tx.claim_token).map((tx) => [tx.id, tx.claim_token])
  );
  saveLocalDataset({
    ...dataset,
    transactions: dataset.transactions.map((tx) =>
      storedTokens.has(tx.id) && !tx.claim_token
        ? { ...tx, claim_token: storedTokens.get(tx.id) }
        : tx
    ),
    users: dataset.users.map(toUserRecord),
    user_types: stored.user_types,
    user_role_assignments: stored.user_role_assignments,
    booth_supporter_perks: stored.booth_supporter_perks,
    digital_albums: stored.digital_albums,
    digital_album_photos: stored.digital_album_photos,
    digital_entitlements: stored.digital_entitlements,
    brand_storage_quotas: stored.brand_storage_quotas,
  });
}

export function mutateLocalDataset<T>(
  mutator: (draft: DemoSeedDataset) => { next: DemoSeedDataset; result: T }
): T {
  const current = loadLocalDataset();
  const { next, result } = mutator(current);
  saveLocalDataset(next);
  return result;
}

/** Demo Mode equivalent of attach_roles(): a stored user row plus its roles. */
export function hydrateUser(
  ds: Pick<DemoSeedDataset, 'user_role_assignments'>,
  record: UserRecord
): User {
  return toApiUser(record, ds.user_role_assignments);
}

export function backfillDemoEventSchedule(event: Event): Event {
  const seedEvent = SEED_EVENT_BY_ID.get(event.id);
  if (!seedEvent) return event;
  const next = { ...event };
  for (const key of SCHEDULE_KEYS) {
    if (next[key] === undefined) next[key] = seedEvent[key] ?? null;
  }
  return next;
}

/** Demo stores saved before Phase 19: like migration 017, only verified events stay ticket-only. */
function backfillDemoCheckInMode(event: Event): Event {
  if (event.check_in_mode !== undefined) return event;
  return { ...event, check_in_mode: event.ticketing_enabled ? 'ticket_required' : 'open' };
}

/** Demo stores saved before Phase 17a / 19 get the seed brand's supporter board and fanmeet goal. */
function backfillDemoFanmeet(tenant: Tenant): Tenant {
  const seeded = SEED_TENANT_BY_ID.get(tenant.id);
  if (!seeded) return tenant;
  const next = { ...tenant };
  if (next.supporter_board_visibility === undefined) {
    next.supporter_board_visibility = seeded.supporter_board_visibility;
  }
  if (next.fanmeet_goal_target_idr === undefined) {
    next.fanmeet_goal_target_idr = seeded.fanmeet_goal_target_idr ?? null;
    next.fanmeet_goal_label = seeded.fanmeet_goal_label ?? null;
    next.supporter_tiers = seeded.supporter_tiers ?? null;
  }
  return next;
}

export function normalizeEventMeetupLocations(event: Event): Event {
  const schedule = Object.fromEntries(
    SCHEDULE_KEYS.map((key) => [key, event[key] ?? null])
  ) as Pick<Event, (typeof SCHEDULE_KEYS)[number]>;
  return {
    ...event,
    ...schedule,
    meetup_locations: Array.isArray(event.meetup_locations)
      ? event.meetup_locations
      : [...DEFAULT_MEETUP_LOCATIONS],
  };
}

export function normalizeTransaction(tx: Transaction): Transaction {
  return { ...tx, items: Array.isArray(tx.items) ? tx.items : [] };
}

/** Strips the walk-up claim_token secret before exposing a transaction to the UI. */
export function withoutClaimToken(tx: Transaction): Transaction {
  const { claim_token: _secret, ...rest } = tx;
  return rest;
}