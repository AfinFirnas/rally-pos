/**
 * Keeps React quiet when a refresh brings nothing new.
 *
 * Every answer from the server (or the Demo Mode store) is a new object tree,
 * even when no value changed, and a new object is a new render. This returns
 * `prev` itself when both are equal; otherwise a tree in which every unchanged
 * table and row is still the old object, so memoized children skip.
 */

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

function rowsById(rows: readonly unknown[]): Map<unknown, unknown> | null {
  if (rows.length === 0 || !isRow(rows[0]) || !('id' in rows[0])) return null;
  return new Map(rows.map((row) => [isRow(row) ? row.id : undefined, row]));
}

export function reuseUnchanged<T>(prev: T, next: T): T {
  if (Object.is(prev, next)) return prev;

  if (Array.isArray(prev) && Array.isArray(next)) {
    // Matched by id: a new row at the top must not make every other row "changed".
    const known = rowsById(prev);
    let same = prev.length === next.length;
    const merged = next.map((item, index) => {
      const before = known && isRow(item) ? known.get(item.id) : prev[index];
      const kept = before === undefined ? item : reuseUnchanged(before, item);
      if (kept !== prev[index]) same = false;
      return kept;
    });
    return (same ? prev : merged) as T;
  }

  if (isRow(prev) && isRow(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const merged: Row = {};
    for (const key of keys) {
      merged[key] = reuseUnchanged(prev[key], next[key]);
      if (!(key in prev) || merged[key] !== prev[key]) same = false;
    }
    return (same ? prev : merged) as T;
  }

  return next;
}
