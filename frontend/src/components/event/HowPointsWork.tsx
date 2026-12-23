import React, { useEffect, useId, useRef, useState } from 'react';
import { Award, Coins, Flame, Info, X } from 'lucide-react';
import { formatIdr } from '../../features/sales/ledgerEngine';
import { formatPoints, scoringRules } from '../../features/sales/scoring';
import type { Event } from '../../types/types';

/** The rules in this event's own numbers. */
export const PointsRules: React.FC<{ event: Event }> = ({ event }) => {
  const rules = scoringRules(event);
  const cap = rules.maxPointableSpendPerBooth;
  const minSpend = rules.minStampSpendIdr;
  return (
    <ul className="space-y-3 text-xs leading-relaxed text-ink-muted">
      <li className="flex gap-2.5">
        <Award className="mt-0.5 h-4 w-4 shrink-0 text-gold-ink" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-ink">
            New booth stamp: +{formatPoints(rules.stampBonusPoints)}
          </strong>
          <br />
          Once per booth, for your first purchase{' '}
          {minSpend > 0 ? `of ${formatIdr(minSpend)} or more` : 'there'}.
        </span>
      </li>
      <li className="flex gap-2.5">
        <Coins className="mt-0.5 h-4 w-4 shrink-0 text-ink" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-ink">
            Spending: +1 pt per {formatIdr(rules.spendPointStep)}
          </strong>
          <br />
          {cap === null
            ? 'Everything you spend at a booth counts.'
            : `Only your first ${formatIdr(cap)} at each booth counts (up to +${formatPoints(
                Math.floor(cap / rules.spendPointStep)
              )}), so one big purchase can’t win the event.`}
        </span>
      </li>
      <li className="flex gap-2.5">
        <Flame className="mt-0.5 h-4 w-4 shrink-0 text-gold-ink" aria-hidden="true" />
        <span>
          <strong className="font-semibold text-ink">Streak: 1.25x points</strong>
          <br />
          Buy at 3 different booths within 60 minutes to earn 1.25x for the next 60 minutes.
        </span>
      </li>
    </ul>
  );
};

/** "How Points Work" button with its popover (the parent card is the anchor). */
export const HowPointsWork: React.FC<{ event: Event }> = ({ event }) => {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Capture: Escape closes this popover before TV Display hears it.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <div ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-controls={panelId}
        className="tm-btn-ghost min-h-[40px] px-3 py-1.5 text-xs"
      >
        <Info className="h-3.5 w-3.5" aria-hidden="true" />
        <span>How Points Work</span>
      </button>
      {open && (
        <div
          id={panelId}
          role="region"
          aria-label="How points work"
          className="motion-fade absolute inset-x-0 top-full z-30 mt-2 rounded-2xl border border-line-strong bg-overlay p-4 shadow-2xl sm:left-auto sm:w-96"
        >
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">How Points Work</h3>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="-m-1.5 flex h-8 w-8 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <PointsRules event={event} />
          <p className="mt-3 border-t border-line pt-3 text-[11px] text-ink-dim">
            Gold Boosts and hidden bounties add extra points. Voided purchases don&rsquo;t count.
          </p>
        </div>
      )}
    </div>
  );
};
