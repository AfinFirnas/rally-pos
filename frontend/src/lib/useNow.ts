import { useEffect, useState } from 'react';
import { startVisibleInterval } from './pageVisibility';

// One shared 1-second interval for every live countdown on the page: each
// subscriber re-renders on the same tick. It runs only while at least one
// component is listening and the page is visible.
//
// Subscribe in the smallest component that shows the time: everything under
// the subscriber re-renders every second.
const listeners = new Set<(nowMs: number) => void>();
let stopTicker: (() => void) | null = null;

function subscribe(listener: (nowMs: number) => void): () => void {
  listeners.add(listener);
  stopTicker ??= startVisibleInterval(() => {
    const now = Date.now();
    listeners.forEach((fn) => fn(now));
  }, 1000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopTicker?.();
      stopTicker = null;
    }
  };
}

/** Current time in ms, updated every second on the shared ticker while `enabled`. */
export function useNow(enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    setNow(Date.now());
    return subscribe(setNow);
  }, [enabled]);
  return now;
}

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Current time in ms, refreshed only when one of the deadlines passes. For
 * parents that need "is it over yet?" but show no countdown themselves.
 */
export function useDeadlineClock(deadlinesMs: readonly number[]): number {
  const [now, setNow] = useState(() => Date.now());
  const next = Math.min(...deadlinesMs.filter((ms) => ms > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return undefined;
    const delay = Math.min(MAX_TIMEOUT_MS, Math.max(0, next - Date.now()) + 50);
    const id = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(id);
  }, [next, now]);
  return now;
}
