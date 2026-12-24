import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Gift, Images } from 'lucide-react';
import { PACKS_PATH } from '../../features/digital/components/PackUnlockedBanner';
import { unlocksPack } from '../../features/digital/packUnlocks';
import { formatIdr } from '../../features/sales/ledgerEngine';
import { formatPoints, scoreTransactions, scoringRules } from '../../features/sales/scoring';
import { TransactionItemsList } from '../../features/sales/components/TransactionItemsList';
import type { Event, EventBooth } from '../../types/types';
import type { EventTransaction } from './buyerUtils';

interface PurchaseHistorySectionProps {
  event: Event;
  transactions: readonly EventTransaction[];
  boothById: ReadonlyMap<string, EventBooth>;
}

export const PurchaseHistorySection: React.FC<PurchaseHistorySectionProps> = ({
  event,
  transactions,
  boothById,
}) => {
  const pointsByTx = useMemo(
    () => scoreTransactions(transactions, scoringRules(event)),
    [transactions, event]
  );

  return (
    <section className="rounded-2xl border border-line bg-surface/95 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-bold text-ink">
          Your Purchase History ({transactions.length})
        </h3>
        <span className="text-xs text-ink-muted">Personal Spend Summary &middot; Private</span>
      </div>

      {transactions.length === 0 ? (
        <p className="mt-3 text-xs text-ink-muted">
          No booth purchases recorded yet. Show your Visitor Checkout QR at any booth to start
          collecting stamps.
        </p>
      ) : (
        <div className="mt-4 space-y-2">
          {transactions.map((tx) => {
            const booth = boothById.get(tx.tenant_event_id);
            const isVoided = tx.status === 'voided';

            return (
              <div
                key={tx.id}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-xs ${
                  isVoided ? 'border-line/60 bg-recess/30 opacity-55' : 'border-line bg-recess/70'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold text-brand-highlight">
                      {booth?.booth_number ?? 'BOOTH'}
                    </span>
                    <span className="font-bold text-ink">{booth?.brand_name ?? 'Creator Booth'}</span>
                    {tx.multiplier_applied > 1 && !isVoided && (
                      <span className="text-[11px] font-bold text-warning-300">
                        &middot; {tx.multiplier_applied}x Boost
                      </span>
                    )}
                    {tx.hit_hidden_bounty && !isVoided && (
                      <span className="inline-flex items-center gap-0.5 text-[11px] font-bold text-accent-300">
                        <Gift className="h-3 w-3" />
                        Secret Bonus
                      </span>
                    )}
                    {isVoided && (
                      <span className="text-[11px] font-bold text-danger-300">&middot; Voided</span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-ink-muted tabular-nums">
                    {new Date(tx.created_at).toLocaleString('id-ID')}
                  </p>
                  <TransactionItemsList items={tx.items} voided={isVoided} className="mt-1" />
                  {unlocksPack(tx) && (
                    <Link
                      to={PACKS_PATH}
                      className="mt-1 inline-flex min-h-[36px] items-center gap-1.5 text-xs font-semibold text-brand-highlight hover:text-ink"
                    >
                      <Images className="h-3.5 w-3.5" aria-hidden="true" />
                      Open in My Collection
                    </Link>
                  )}
                </div>

                <div className="text-right font-mono tabular-nums">
                  <p className="font-bold text-ink">Paid: {formatIdr(tx.actual_amount_idr)}</p>
                  <p className="text-[11px] text-warning-300">
                    +{formatPoints(pointsByTx.get(tx.id) ?? 0)}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
