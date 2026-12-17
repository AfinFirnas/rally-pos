/**
 * Demo Mode Master Ledger: mirror of backend/app/sales/ledger_page.py
 * (same filters, newest-first order and keyset cursor).
 */
import { buildBoothMap } from '../../lib/booths';
import { UNCLAIMED_LABEL, WALK_UP_LABEL } from './walkUp';
import { ApiHttpError } from '../../services/api/http';
import { normalizeTransaction, withoutClaimToken } from '../../services/api/localStore';
import {
  INVALID_LEDGER_CURSOR_MESSAGE,
  type LedgerEntry,
  type LedgerPageResponse,
  type LedgerQuery,
  type LedgerStatusFilter,
} from './salesContracts';
import type { DemoSeedDataset, Transaction } from '../../types/types';

function encodeLedgerCursor(tx: Transaction): string {
  return btoa(JSON.stringify({ t: tx.created_at, id: tx.id }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function decodeLedgerCursor(cursor: string): { t: string; id: string } {
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const parsed = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as {
      t?: unknown;
      id?: unknown;
    };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string' || Number.isNaN(Date.parse(parsed.t))) {
      throw new Error('bad cursor');
    }
    return { t: parsed.t, id: parsed.id };
  } catch {
    throw new ApiHttpError(INVALID_LEDGER_CURSOR_MESSAGE, 400);
  }
}

/** Demo Mode mirror of backend fetch_ledger_page(): same filters, order and cursor rules. */
export function buildLocalLedgerPage(
  ds: DemoSeedDataset,
  query: LedgerQuery & { limit: number; status: LedgerStatusFilter }
): LedgerPageResponse {
  const eventsById = new Map(ds.events.map((e) => [e.id, e]));
  const boothMap = buildBoothMap(ds);
  const participantsById = new Map(ds.event_participants.map((p) => [p.id, p]));
  const usersById = new Map(ds.users.map((u) => [u.id, u]));
  const term = (query.q ?? '').trim().toLowerCase();

  const rows: LedgerEntry[] = [];
  for (const tx of ds.transactions) {
    if (query.eventId && tx.event_id !== query.eventId) continue;
    if (query.status === 'completed' && tx.status !== 'completed') continue;
    if (query.status === 'voided' && tx.status !== 'voided') continue;
    if (query.status === 'flagged' && !tx.is_flagged) continue;
    const booth = boothMap.get(tx.tenant_event_id);
    const isWalkUp = tx.participant_id === null;
    const participant = tx.participant_id ? participantsById.get(tx.participant_id) : undefined;
    const entry: LedgerEntry = {
      transaction: normalizeTransaction(withoutClaimToken(tx)),
      event_name: eventsById.get(tx.event_id)?.name ?? 'Event',
      booth_number: booth?.booth_number ?? '-',
      brand_name: booth?.brand_name ?? 'Booth',
      visitor_username: isWalkUp
        ? WALK_UP_LABEL
        : (participant && usersById.get(participant.user_id)?.username) || 'Visitor',
      visitor_qr: isWalkUp ? UNCLAIMED_LABEL : participant?.qr_code ?? '-',
      is_walk_up: isWalkUp,
    };
    if (
      term &&
      ![entry.visitor_username, entry.visitor_qr, entry.brand_name, entry.booth_number, entry.event_name].some(
        (field) => field.toLowerCase().includes(term)
      )
    ) {
      continue;
    }
    rows.push(entry);
  }

  // Newest first by (created_at, id), exactly like ORDER BY created_at DESC, id DESC.
  const key = (tx: Transaction): [number, string] => [Date.parse(tx.created_at), tx.id];
  const isBefore = (a: [number, string], b: [number, string]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  rows.sort((x, y) => {
    const a = key(x.transaction);
    const b = key(y.transaction);
    return isBefore(a, b) ? 1 : isBefore(b, a) ? -1 : 0;
  });

  let remaining = rows;
  if (query.cursor) {
    const cursor = decodeLedgerCursor(query.cursor);
    const cursorKey: [number, string] = [Date.parse(cursor.t), cursor.id];
    remaining = rows.filter((row) => isBefore(key(row.transaction), cursorKey));
  }
  const page = remaining.slice(0, query.limit);
  const hasMore = remaining.length > query.limit;
  return {
    entries: page,
    total_count: rows.length,
    has_more: hasMore,
    next_cursor: hasMore && page.length > 0 ? encodeLedgerCursor(page[page.length - 1].transaction) : null,
    limit: query.limit,
  };
}
