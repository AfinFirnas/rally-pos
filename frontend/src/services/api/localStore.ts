// ============================================================================
// Demo Mode store: the whole dataset in localStorage (or memory under Node).
//
// Used as the fallback of every API call (see http.ts) and by the UI to keep
// Demo Mode state across reloads. Older saved stores are migrated on load.
// ============================================================================

import { DEMO_SEED_DATA } from '../../db/seed';
import { withTotalBuyers } from '../../features/sales/ledgerEngine';
import {
  isLegacyDemoDataset,
  isPrePhase2DemoDataset,
  migrateLegacyDemoDataset,
  migratePhase2DemoDataset,
  type Phase1Dataset,
} from '../../lib/demoMigration';
import { toApiUser, toUserRecord } from '../../features/identity/roles';
import { DEFAULT_MEETUP_LOCATIONS } from '../../types/types';
import type { ClientDataset, DemoSeedDataset, Event, Transaction, User, UserRecord } from '../../types/types';

export const DEMO_STORE_KEY = 'rallypos_demo_dataset_v1';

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

export function loadLocalDataset(): DemoSeedDataset {
  if (typeof window === 'undefined') {
    if (!memoryDatasetCache) {
      memoryDatasetCache = cloneSeedDataset();
    }
    return memoryDatasetCache;
  }
  try {
    const raw = window.localStorage.getItem(DEMO_STORE_KEY);
    if (!raw) {
      const fresh = cloneSeedDataset();
      memoryDatasetCache = fresh;
      return fresh;
    }
    let parsed = JSON.parse(raw) as DemoSeedDataset;
    let migrated = false;
    if (isLegacyDemoDataset(parsed)) {
      // Pre-Phase-1 save (per-event tenants, item_summary): upgrade in place once.
      parsed = migrateLegacyDemoDataset(parsed, createUuid) as unknown as DemoSeedDataset;
      migrated = true;
    }
    if (isPrePhase2DemoDataset(parsed)) {
      // Pre-Phase-2 save (users.is_merchant / is_admin): move to role assignments.
      parsed = migratePhase2DemoDataset(parsed as unknown as Phase1Dataset, createUuid);
      migrated = true;
    }
    if (
      !Array.isArray(parsed.users) ||
      !Array.isArray(parsed.events) ||
      !Array.isArray(parsed.tenants) ||
      !Array.isArray(parsed.tenant_events) ||
      !Array.isArray(parsed.user_types) ||
      !Array.isArray(parsed.user_role_assignments)
    ) {
      const fresh = cloneSeedDataset();
      memoryDatasetCache = fresh;
      return fresh;
    }
    const transactions = (parsed.transactions ?? []).map(normalizeTransaction);
    const normalized: DemoSeedDataset = {
      ...parsed,
      events: parsed.events.map((e) => normalizeEventMeetupLocations(backfillDemoEventSchedule(e))),
      transactions,
      // total_buyers is derived; always recompute it from local transactions.
      tenant_events: withTotalBuyers(parsed.tenant_events, transactions),
    };
    if (migrated) {
      saveLocalDataset(normalized);
    }
    memoryDatasetCache = normalized;
    return normalized;
  } catch {
    const fresh = cloneSeedDataset();
    memoryDatasetCache = fresh;
    return fresh;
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

/** The Demo Mode store as the UI sees it: users hydrated with their roles. */
export function toClientDataset(dataset: DemoSeedDataset): ClientDataset {
  const { user_types: _types, user_role_assignments: assignments, ...rest } = dataset;
  return {
    ...rest,
    // Like the live API, the UI never holds walk-up claim secrets.
    transactions: dataset.transactions.map((tx) => (tx.claim_token ? withoutClaimToken(tx) : tx)),
    users: dataset.users.map((u) => toApiUser(u, assignments)),
  };
}

export function loadClientDataset(): ClientDataset {
  return toClientDataset(loadLocalDataset());
}

/**
 * Persist UI state to the Demo Mode store. Role tables are never taken from
 * the UI: every role change goes through apiClient, so the stored
 * user_types / user_role_assignments are always the source of truth.
 */
export function saveClientDataset(dataset: ClientDataset): void {
  const stored = loadLocalDataset();
  // Walk-up claim secrets live only in the store: keep them (the UI copy has none).
  const storedTokens = new Map(
    stored.transactions.filter((tx) => tx.claim_token).map((tx) => [tx.id, tx.claim_token])
  );
  saveLocalDataset({
    ...dataset,
    transactions: dataset.transactions.map((tx) =>
      storedTokens.has(tx.id) && !tx.claim_token ? { ...tx, claim_token: storedTokens.get(tx.id) } : tx
    ),
    users: dataset.users.map(toUserRecord),
    user_types: stored.user_types,
    user_role_assignments: stored.user_role_assignments,
  });
}

export function mutateLocalDataset<T>(mutator: (draft: DemoSeedDataset) => { next: DemoSeedDataset; result: T }): T {
  const current = loadLocalDataset();
  const { next, result } = mutator(current);
  saveLocalDataset(next);
  return result;
}

/** Demo Mode equivalent of attach_roles(): a stored user row plus its roles. */
export function hydrateUser(ds: Pick<DemoSeedDataset, 'user_role_assignments'>, record: UserRecord): User {
  return toApiUser(record, ds.user_role_assignments);
}

// ----------------------------------------------------------------------------
// Normalizers for rows saved by older builds
// ----------------------------------------------------------------------------

const SCHEDULE_KEYS = ['start_date', 'end_date', 'event_time', 'venue_location'] as const;

/**
 * Demo stores saved before migration 008 lack schedule fields: seeded events
 * get the seed's values (like the migration's backfill), others stay unset.
 */
export function backfillDemoEventSchedule(event: Event): Event {
  const seedEvent = DEMO_SEED_DATA.events.find((e) => e.id === event.id);
  if (!seedEvent) return event;
  const next = { ...event };
  for (const key of SCHEDULE_KEYS) {
    if (next[key] === undefined) next[key] = seedEvent[key] ?? null;
  }
  return next;
}

export function normalizeEventMeetupLocations(event: Event): Event {
  // Servers before migration 008 omit the schedule fields: treat as unset.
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

/** The local store keeps claim_token; the UI-facing copy never needs it. */
export function withoutClaimToken(tx: Transaction): Transaction {
  const { claim_token: _secret, ...rest } = tx;
  return rest;
}
