import { toCsv } from '../../lib/csv';
import type { BoothSupporter, SupporterScope } from './supporterContracts';

/** The board as shown: anonymous supporters stay masked and no user ids are exported. */
export function supportersCsv(supporters: readonly BoothSupporter[]): string {
  return toCsv(
    [
      'rank',
      'supporter',
      'total_spend_idr',
      'transactions',
      'items',
      'last_visit_at',
      'perk_claimed',
      'perk_note',
    ],
    supporters.map((s) => [
      s.rank,
      s.display_name,
      s.total_spend_idr,
      s.transaction_count,
      s.items_count,
      s.last_visit_at,
      s.perk_claimed ? 'yes' : 'no',
      s.perk_note,
    ])
  );
}

/** e.g. "top-supporters-a-01-this-event-2025-05-17.csv" */
export function supportersCsvFilename(boothNumber: string, scope: SupporterScope, now: Date): string {
  const booth = boothNumber.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'booth';
  return `top-supporters-${booth}-${scope === 'event' ? 'this-event' : 'all-time'}-${now.toISOString().slice(0, 10)}.csv`;
}
