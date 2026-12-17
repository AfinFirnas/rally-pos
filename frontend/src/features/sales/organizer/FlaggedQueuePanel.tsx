import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import type { Event } from '../../../types/types';
import { formatIdr } from '../ledgerEngine';
import { UNCLAIMED_LABEL, WALK_UP_LABEL } from '../walkUp';
import type { FlaggedQueue } from './useFlaggedQueue';

/** Flagged Activity Queue: rapid-fire and high-value anomalies awaiting organizer review. */
export const FlaggedQueuePanel: React.FC<{ selectedEvent: Event; queue: FlaggedQueue }> = ({ selectedEvent, queue }) => {
  const { dataset: liveDataset } = useApp();
  const { userMap, boothMap, flaggedTransactions, handleDismissFraudFlag, handleAdminVoidTransaction } = queue;
  return (
    <section
      id="flagged-activity-queue"
      className="scroll-mt-20 rounded-2xl border border-danger-500/30 bg-surface/95 p-6 shadow-xl"
    >
      <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
        <AlertTriangle className="h-5 w-5 text-danger-400" />
        Flagged Activity Queue ({flaggedTransactions.length})
      </h2>
      <p className="mt-1 text-xs text-ink-muted">
        Rapid-fire cross-booth scan anomalies or unusual high-value orders awaiting review.
      </p>

      {flaggedTransactions.length === 0 ? (
        <p className="mt-4 rounded-xl border border-line bg-recess/60 p-4 text-xs text-ink-muted">
          No flagged anomalies in {selectedEvent.name}.
        </p>
      ) : (
        <div className="mt-4 space-y-2.5">
          {flaggedTransactions.map((tx) => {
            const booth = boothMap.get(tx.tenant_event_id);
            const part = tx.participant_id
              ? liveDataset.event_participants.find((p) => p.id === tx.participant_id)
              : undefined;
            const buyer = part ? userMap.get(part.user_id) : undefined;
            const walkUp = tx.participant_id === null;
            return (
              <div
                key={tx.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger-500/35 bg-danger-950/20 px-4 py-3 text-xs"
              >
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-ink">
                      {walkUp
                        ? `${WALK_UP_LABEL} (${UNCLAIMED_LABEL})`
                        : `${buyer?.username ?? 'Visitor'} (${part?.qr_code ?? '-'})`}
                    </span>
                    <span className="text-ink-muted">&rarr;</span>
                    <span className="font-semibold text-brand-highlight">
                      {booth?.booth_number} {booth?.brand_name}
                    </span>
                    <span className="rounded bg-danger-500/20 px-2 py-0.5 font-bold text-danger-200">
                      {tx.flag_reason ?? 'ANOMALY'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-muted">
                    Actual: {formatIdr(tx.actual_amount_idr)} &middot; Leaderboard:{' '}
                    {formatIdr(tx.leaderboard_amount_idr)} &middot;{' '}
                    {new Date(tx.created_at).toLocaleString('id-ID')}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleDismissFraudFlag(tx.id)}
                    className="rounded-lg border border-line-strong bg-raised px-3 py-1.5 font-semibold text-ink hover:bg-line-strong"
                  >
                    Dismiss Flag
                  </button>
                  {tx.status === 'completed' && (
                    <button
                      type="button"
                      onClick={() => void handleAdminVoidTransaction(tx)}
                      className="tm-btn-danger rounded-lg px-3 py-1.5"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      Void Order
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
