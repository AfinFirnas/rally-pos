/** Which of a buyer's purchases unlocked a photo pack. */
import type { Transaction, TransactionItem } from '../../types/types';

type Sale = Pick<Transaction, 'status' | 'created_at'> & { items: readonly TransactionItem[] };

/** How long the banner stays on the event page after buying a pack. */
const BANNER_MS = 2 * 60 * 60 * 1000;

export const unlocksPack = (sale: Pick<Sale, 'status' | 'items'>): boolean =>
  sale.status !== 'voided' && sale.items.some((line) => Boolean(line.digital_album_id));

export const hasFreshPack = (sales: readonly Sale[], nowMs: number): boolean =>
  sales.some((sale) => unlocksPack(sale) && nowMs - Date.parse(sale.created_at) < BANNER_MS);
