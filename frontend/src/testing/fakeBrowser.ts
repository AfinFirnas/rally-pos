// Just enough of a browser for Node tests of Demo Mode: localStorage and events.

export interface FakeBrowser {
  storage: Map<string, string>;
  /** How often localStorage was read and written. */
  calls: { getItem: number; setItem: number };
  setHidden(hidden: boolean): void;
  /** Like opening the app again: whatever it held in memory is gone. */
  reopen(): void;
}

export function installFakeBrowser(): FakeBrowser {
  const storage = new Map<string, string>();
  const calls = { getItem: 0, setItem: 0 };
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const document = { hidden: false };
  const emit = (type: string, event: unknown) => listeners.get(type)?.forEach((fn) => fn(event));

  (globalThis as { window?: unknown }).window = {
    document,
    localStorage: {
      getItem: (key: string) => {
        calls.getItem += 1;
        return storage.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        calls.setItem += 1;
        storage.set(key, value);
      },
      removeItem: (key: string) => void storage.delete(key),
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, (listeners.get(type) ?? new Set()).add(fn));
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => void listeners.get(type)?.delete(fn),
    dispatchEvent: () => true,
  };

  return {
    storage,
    calls,
    setHidden(hidden) {
      document.hidden = hidden;
      emit('visibilitychange', {});
    },
    // The store drops its memory when another tab clears localStorage.
    reopen: () => emit('storage', { key: null }),
  };
}
