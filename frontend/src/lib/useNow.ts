import { useEffect, useState } from 'react';

// One shared 1-second interval for every live countdown on the page: each
// subscriber re-renders on the same tick, and the interval only runs while at
// least one component is listening.
const listeners = new Set<(nowMs: number) => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function subscribe(listener: (nowMs: number) => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    timer = setInterval(() => {
      const now = Date.now();
      listeners.forEach((fn) => fn(now));
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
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
