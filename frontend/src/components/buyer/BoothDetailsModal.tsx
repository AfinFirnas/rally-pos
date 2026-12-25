import React, { useEffect } from 'react';
import { AtSign, Award, CheckCircle2, Store, X, Zap } from 'lucide-react';
import { BoothTopSupporters } from '../../features/sales/components/SupporterPodiumCard';
import { formatIdr } from '../../features/sales/ledgerEngine';
import { resolveBoothStampImage } from '../../lib/stampBadge';
import type { Event, EventBooth } from '../../types/types';
import { CountdownText } from './CountdownText';
import { coldBountyEndsAt } from './buyerUtils';

interface BoothDetailsModalProps {
  event: Event;
  booth: EventBooth | null;
  unlocked: boolean;
  /** Its Gold Spotlight is running. */
  inSpotlight: boolean;
  onClose: () => void;
}

/**
 * Phase 13: Displays booth identity, stamp status, and Gold Spotlight only, plus
 * the Top Supporters card when the seller made it public. Merchandise lists,
 * prices, and stock stay hidden so visitors explore in person.
 */
export const BoothDetailsModal: React.FC<BoothDetailsModalProps> = ({
  event,
  booth,
  unlocked,
  inSpotlight,
  onClose,
}) => {
  useEffect(() => {
    if (!booth) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [booth, onClose]);

  if (!booth) return null;

  const stampImg = resolveBoothStampImage(
    booth.resolved_stamp_image_url,
    booth.booth_number,
    booth.brand_name
  );
  const spotlightEndsAt = coldBountyEndsAt(booth);

  return (
    <div
      className="motion-fade fixed inset-0 !mt-0 z-50 flex items-end justify-center bg-scrim/80 p-0 sm:items-center sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`Booth ${booth.booth_number} details`}
    >
      <div
        className="motion-panel max-h-[92vh] w-full max-w-md overflow-y-auto rounded-t-3xl border border-line bg-overlay p-6 shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <img
              src={stampImg}
              alt={booth.brand_name}
              className="h-14 w-14 rounded-xl border border-line-strong object-cover"
            />
            <div>
              <span className="font-mono text-xs font-bold text-brand-highlight">
                Booth {booth.booth_number}
              </span>
              <h3 className="text-lg font-bold text-ink">{booth.brand_name}</h3>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl text-ink-muted hover:bg-raised hover:text-ink"
            aria-label="Close booth details"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-3 text-xs leading-relaxed text-ink-soft">
          {booth.description || 'Creator booth participating in this event rally.'}
        </p>

        <dl className="mt-4 space-y-2 text-xs">
          {booth.social_handle && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-recess/70 px-3.5 py-2.5">
              <dt className="flex items-center gap-1.5 font-semibold text-ink-muted">
                <AtSign className="h-3.5 w-3.5" />
                Social
              </dt>
              <dd className="min-w-0 truncate font-medium text-ink">{booth.social_handle}</dd>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-recess/70 px-3.5 py-2.5">
            <dt className="flex items-center gap-1.5 font-semibold text-ink-muted">
              <Award className="h-3.5 w-3.5" />
              Stamp
            </dt>
            <dd>
              {unlocked ? (
                <span className="inline-flex items-center gap-1 font-semibold text-success-300">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Stamped
                </span>
              ) : (
                <span className="font-medium text-ink-soft">
                  Spend {formatIdr(event.min_stamp_spend_idr)} to stamp
                </span>
              )}
            </dd>
          </div>

          {inSpotlight && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-warning-400/50 bg-warning-500/10 px-3.5 py-2.5">
              <dt className="flex items-center gap-1.5 font-semibold text-warning-300">
                <Zap className="h-3.5 w-3.5" />
                Gold Spotlight
              </dt>
              <dd className="font-semibold text-warning-300 tabular-nums">
                {spotlightEndsAt !== null ? (
                  <>
                    <CountdownText endsAtMs={spotlightEndsAt} /> left
                  </>
                ) : (
                  'On now'
                )}
              </dd>
            </div>
          )}
        </dl>

        <BoothTopSupporters eventId={event.id} boothId={booth.id} />

        <p className="mt-3 flex items-center gap-1.5 text-[11px] text-ink-muted">
          <Store className="h-3.5 w-3.5 shrink-0" />
          Visit booth {booth.booth_number} in person to see what&rsquo;s on sale.
        </p>
      </div>
    </div>
  );
};