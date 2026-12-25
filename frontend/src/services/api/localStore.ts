// ============================================================================
// Demo Mode store: the "server" behind the local fallbacks (see http.ts).
//
// It lives in memory and is saved to localStorage in the background:
//  - localStorage is parsed once per page load (and again when another tab
//    saved), never per read;
//  - a burst of changes is saved as one write while the browser is idle, and at
//    the latest when the page is hidden or closed.
// Uploaded photos are not part of it (features/digital/demoPhotoFiles.ts).
// ============================================================================

import { DEMO_SEED_DATA } from '../../db/seed';
import { toApiUser, toUserRecord } from '../../features/identity/roles';
import type { ClientDataset, DemoSeedDataset, Transaction, User, UserRecord } from '../../types/types';
import { upgradeStoredDataset } from './demoStoreUpgrade';

export { normalizeEventMeetupLocations, normalizeTransaction } from './demoStoreUpgrade';

/** The number is the store's schema version. Raise it when saved data needs an upgrade. */
export const DEMO_STORE_KEY = 'rallypos_demo_dataset_v2';
/** Saved before Phase 20: upgraded once (or reseeded), then removed. */
const PREVIOUS_STORE_KEY = 'rallypos_demo_dataset_v1';

const SAVE_DELAY_MS = 400;

let cached: DemoSeedDataset | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let watching = false;
const changeListeners = new Set<() => void>();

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

function watchBrowser(): void {
  if (watching || typeof window === 'undefined' || !window.addEventListener) return;
  watching = true;
  window.addEventListener('storage', (e) => {
    // key null: another tab cleared everything.
    if (e.key !== DEMO_STORE_KEY && e.key !== null) return;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = null;
    cached = null;
    for (const listener of changeListeners) listener();
  });
  window.addEventListener('pagehide', flushLocalDataset);
  window.addEventListener('visibilitychange', () => {
    if (window.document?.hidden) flushLocalDataset();
  });
}

/** `listener` runs after another tab changed the store. */
export function subscribeLocalDataset(listener: () => void): () => void {
  watchBrowser();
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function readStoredDataset(): DemoSeedDataset | null {
  if (typeof window === 'undefined') return null;
  try {
    const current = window.localStorage.getItem(DEMO_STORE_KEY);
    const raw = current ?? window.localStorage.getItem(PREVIOUS_STORE_KEY);
    if (!raw) return null;
    const dataset = upgradeStoredDataset(JSON.parse(raw), createUuid);
    // Upgraded or unusable: the next visit finds a clean store.
    if (!current || !dataset) scheduleSave();
    return dataset;
  } catch {
    return null;
  }
}

export function loadLocalDataset(): DemoSeedDataset {
  watchBrowser();
  cached ??= readStoredDataset() ?? cloneSeedDataset();
  return cached;
}

export function saveLocalDataset(dataset: DemoSeedDataset): void {
  watchBrowser();
  cached = dataset;
  scheduleSave();
}

function scheduleSave(): void {
  if (typeof window === 'undefined' || saveTimer !== null) return;
  saveTimer = setTimeout(() => {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(flushLocalDataset, { timeout: 1_000 });
    } else {
      flushLocalDataset();
    }
  }, SAVE_DELAY_MS);
}

/** Write the pending changes now. Does nothing when there are none. */
export function flushLocalDataset(): void {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    window.localStorage.setItem(DEMO_STORE_KEY, JSON.stringify(loadLocalDataset()));
    window.localStorage.removeItem(PREVIOUS_STORE_KEY);
  } catch {
    // Storage is full or blocked: the demo keeps working until the tab closes.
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
 * Only for state that came from this store, never for a live server's answer.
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
  if (next !== current) saveLocalDataset(next);
  return result;
}

/** Demo Mode equivalent of attach_roles(): a stored user row plus its roles. */
export function hydrateUser(
  ds: Pick<DemoSeedDataset, 'user_role_assignments'>,
  record: UserRecord
): User {
  return toApiUser(record, ds.user_role_assignments);
}

/** Strips the walk-up claim_token secret before exposing a transaction to the UI. */
export function withoutClaimToken(tx: Transaction): Transaction {
  const { claim_token: _secret, ...rest } = tx;
  return rest;
}
