/**
 * A random 6-digit Void PIN to start a new event with. A fixed default would
 * be known to every booth, and the PIN is what stops them voiding sales alone.
 */
export function randomVoidPin(): string {
  const [value] = crypto.getRandomValues(new Uint32Array(1));
  return String(value % 1_000_000).padStart(6, '0');
}
