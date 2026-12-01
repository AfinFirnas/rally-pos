// ============================================================================
// DEVICE PREFERENCES (localStorage, this browser only — never synced to the API)
// ============================================================================
//
// One store for the small per-device settings the Settings modal edits. The
// POS terminal, the Event Hub sound toggle and the sound engine all read from
// here, so changing a value in one place updates the others immediately.

import { useCallback, useSyncExternalStore } from 'react';

export type PaymentMethodPreference = 'qris' | 'cash';
export type CatalogDensity = 'comfortable' | 'compact';

export interface PosPreferences {
  soundMuted: boolean;
  defaultPaymentMethod: PaymentMethodPreference;
  catalogDensity: CatalogDensity;
}

export const POS_PREFERENCE_DEFAULTS: PosPreferences = {
  soundMuted: false,
  defaultPaymentMethod: 'qris',
  catalogDensity: 'comfortable',
};

export const POS_PREFERENCE_KEYS: Record<keyof PosPreferences, string> = {
  soundMuted: 'rallypos_pref_sound_muted_v1',
  defaultPaymentMethod: 'rallypos_pref_default_payment_v1',
  catalogDensity: 'rallypos_pref_catalog_density_v1',
};

const CHANGE_EVENT = 'rallypos:preferences-change';

/** Turns a stored string back into a valid value, falling back to the default. */
export function parsePreference<K extends keyof PosPreferences>(
  key: K,
  raw: string | null
): PosPreferences[K] {
  const fallback = POS_PREFERENCE_DEFAULTS[key];
  if (raw === null) return fallback;
  switch (key) {
    case 'soundMuted':
      return (raw === '1' ? true : raw === '0' ? false : fallback) as PosPreferences[K];
    case 'defaultPaymentMethod':
      return (raw === 'qris' || raw === 'cash' ? raw : fallback) as PosPreferences[K];
    case 'catalogDensity':
      return (raw === 'comfortable' || raw === 'compact' ? raw : fallback) as PosPreferences[K];
    default:
      return fallback;
  }
}

export function serializePreference<K extends keyof PosPreferences>(
  key: K,
  value: PosPreferences[K]
): string {
  if (key === 'soundMuted') return value ? '1' : '0';
  return String(value);
}

function getStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null; // Private mode / blocked site data.
  }
}

// In-memory copy so hot paths (every POS tap plays a sound) skip storage reads.
// Also keeps settings working for this tab when storage is unavailable.
const cache: Partial<PosPreferences> = {};

export function readPreference<K extends keyof PosPreferences>(key: K): PosPreferences[K] {
  if (key in cache) return cache[key] as PosPreferences[K];
  let raw: string | null = null;
  try {
    raw = getStorage()?.getItem(POS_PREFERENCE_KEYS[key]) ?? null;
  } catch {
    raw = null;
  }
  const value = parsePreference(key, raw);
  cache[key] = value;
  return value;
}

export function writePreference<K extends keyof PosPreferences>(
  key: K,
  value: PosPreferences[K]
): void {
  cache[key] = value;
  try {
    getStorage()?.setItem(POS_PREFERENCE_KEYS[key], serializePreference(key, value));
  } catch {
    // Quota / blocked storage: the in-memory value still applies to this tab.
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { key } }));
  }
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const handleStorage = (e: StorageEvent) => {
    // Another tab changed a preference: drop our copy so the next read picks it up.
    const key = (Object.keys(POS_PREFERENCE_KEYS) as Array<keyof PosPreferences>).find(
      (k) => POS_PREFERENCE_KEYS[k] === e.key
    );
    if (key || e.key === null) {
      if (key) delete cache[key];
      else for (const k of Object.keys(cache)) delete cache[k as keyof PosPreferences];
      onChange();
    }
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('storage', handleStorage);
  };
}

/** React binding: `[value, setValue]` that stays in sync across components and tabs. */
export function usePosPreference<K extends keyof PosPreferences>(
  key: K
): [PosPreferences[K], (value: PosPreferences[K]) => void] {
  const value = useSyncExternalStore(
    subscribe,
    () => readPreference(key),
    () => POS_PREFERENCE_DEFAULTS[key]
  );
  const setValue = useCallback((next: PosPreferences[K]) => writePreference(key, next), [key]);
  return [value, setValue];
}
