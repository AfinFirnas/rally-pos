/**
 * Demo Mode mirror of backend app/sales/void_pin.py: constant-time Void PIN
 * comparison and a per-user sliding window over FAILED attempts
 * (5 failures per 60 seconds -> 429 until the oldest leaves the window).
 */

export const VOID_PIN_MAX_FAILURES = 5;
export const VOID_PIN_WINDOW_MS = 60_000;
export const INVALID_VOID_PIN_MESSAGE = 'INVALID_VOID_PIN: Invalid Organizer Admin PIN.';

export function voidPinLockedMessage(retryAfterSeconds: number): string {
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
  return `VOID_PIN_LOCKED: Too many incorrect Void PIN attempts. Try again in ${retryAfterSeconds} ${unit}.`;
}

/** Strips the machine code prefix for display ("VOID_PIN_LOCKED: Too many..." -> "Too many..."). */
export function voidErrorForDisplay(raw: string): string {
  if (raw.includes('INVALID_VOID_PIN')) return 'Invalid Organizer Admin PIN.';
  const locked = raw.match(/VOID_PIN_LOCKED:\s*(.*)$/);
  return locked ? locked[1] : raw;
}

/** Same result for equal strings, without exiting early on the first mismatch. */
export function voidPinMatches(provided: string, expected: string): boolean {
  const a = new TextEncoder().encode(provided ?? '');
  const b = new TextEncoder().encode(expected ?? '');
  let diff = a.length ^ b.length;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export class SlidingWindowLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly maxFailures: number = VOID_PIN_MAX_FAILURES,
    private readonly windowMs: number = VOID_PIN_WINDOW_MS,
    private readonly clock: () => number = Date.now
  ) {}

  private prune(key: string, now: number): number[] {
    const kept = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (kept.length === 0) this.failures.delete(key);
    else this.failures.set(key, kept);
    return kept;
  }

  /** Whole seconds until the user may try again, or null when not blocked. */
  retryAfterSeconds(key: string): number | null {
    const now = this.clock();
    const bucket = this.prune(key, now);
    if (bucket.length < this.maxFailures) return null;
    return Math.max(1, Math.ceil((this.windowMs - (now - bucket[0])) / 1000));
  }

  recordFailure(key: string): void {
    const now = this.clock();
    this.failures.set(key, [...this.prune(key, now), now]);
  }

  reset(key?: string): void {
    if (key === undefined) this.failures.clear();
    else this.failures.delete(key);
  }
}

export const demoVoidPinLimiter = new SlidingWindowLimiter();
