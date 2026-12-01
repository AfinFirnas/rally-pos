import React from 'react';
import { formatIdr } from '../lib/ledgerEngine';
import type { TransactionItem } from '../types/types';

interface TransactionItemsListProps {
  items: readonly TransactionItem[];
  /** Strike through lines of a voided sale (the receipt itself never changes). */
  voided?: boolean;
  /** Show a total row under the lines. */
  showTotal?: boolean;
  className?: string;
}

/**
 * Itemized receipt lines (transaction_items snapshots). Names and prices are
 * exactly what was charged at checkout, even if the menu changed since.
 */
export const TransactionItemsList: React.FC<TransactionItemsListProps> = ({
  items,
  voided = false,
  showTotal = false,
  className = '',
}) => {
  if (items.length === 0) return null;
  const total = items.reduce((sum, line) => sum + line.subtotal_idr, 0);

  return (
    <ul
      aria-label="Receipt items"
      className={`space-y-0.5 text-[11px] ${voided ? 'text-slate-500 line-through' : 'text-slate-300'} ${className}`}
    >
      {items.map((line) => (
        <li key={line.id} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate">
            <span className="font-semibold">{line.quantity}&times;</span>{' '}
            {line.item_name_snapshot}
            {line.quantity > 1 && (
              <span className="text-slate-500"> @ {formatIdr(line.unit_price_idr)}</span>
            )}
          </span>
          <span className="shrink-0 font-mono">{formatIdr(line.subtotal_idr)}</span>
        </li>
      ))}
      {showTotal && items.length > 1 && (
        <li className="flex items-baseline justify-between gap-3 border-t border-slate-800 pt-0.5 font-semibold">
          <span>Total</span>
          <span className="font-mono">{formatIdr(total)}</span>
        </li>
      )}
    </ul>
  );
};
