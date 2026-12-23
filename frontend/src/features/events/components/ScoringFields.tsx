import React, { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatIdr, parseIdrInput } from '../../sales/ledgerEngine';
import { maxPointsPerBooth, type ScoringDraft } from '../scoringDraft';

const LABEL_CLASS = 'mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft';
const INPUT_CLASS =
  'w-full rounded-xl border border-line-strong bg-recess px-3 py-2 font-mono text-xs text-ink disabled:opacity-50';

/**
 * Leaderboard scoring inputs, used by Create Event and the event card's
 * Scoring editor. Renders grid cells: the parent is a 2-column grid.
 */
export const ScoringFields: React.FC<{
  draft: ScoringDraft;
  onChange: (draft: ScoringDraft) => void;
  disabled?: boolean;
}> = ({ draft, onChange, disabled }) => {
  const id = useId();
  const [advanced, setAdvanced] = useState(false);
  const boothMax = maxPointsPerBooth(draft);
  const set = (patch: Partial<ScoringDraft>) => onChange({ ...draft, ...patch });

  return (
    <>
      <div>
        <label htmlFor={`${id}-cap`} className={LABEL_CLASS}>
          Max Pointable Spend / Booth (Rp)
        </label>
        <input
          id={`${id}-cap`}
          type="text"
          inputMode="numeric"
          disabled={disabled || draft.noCap}
          value={draft.noCap ? 'No cap' : formatIdr(parseIdrInput(draft.cap))}
          onChange={(e) => set({ cap: e.target.value })}
          aria-describedby={`${id}-note`}
          className={INPUT_CLASS}
        />
      </div>

      <div className="space-y-2 sm:col-span-2">
        <p id={`${id}-note`} className="text-[11px] leading-relaxed text-ink-muted">
          {draft.noCap
            ? 'Without a cap, one expensive purchase can take Rank #1 on its own.'
            : 'Only this much of a visitor’s spending at one booth earns points, so a single expensive purchase can’t win the event.'}
          {boothMax !== null && (
            <>
              {' '}
              <strong className="font-semibold text-ink-soft tabular-nums">
                Max {boothMax.toLocaleString('id-ID')} pts per booth
              </strong>{' '}
              before streaks.
            </>
          )}
        </p>
        <button
          type="button"
          onClick={() => setAdvanced((prev) => !prev)}
          aria-expanded={advanced}
          aria-controls={`${id}-advanced`}
          className="inline-flex min-h-[32px] items-center gap-1 text-xs font-semibold text-brand-highlight hover:text-ink"
        >
          <ChevronDown
            className={`h-3.5 w-3.5 transition ${advanced ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
          Advanced scoring
        </button>
        {advanced && (
          <div
            id={`${id}-advanced`}
            className="grid gap-3 rounded-xl border border-line bg-recess/60 p-3 sm:grid-cols-2"
          >
            <div>
              <label htmlFor={`${id}-stamp`} className={LABEL_CLASS}>
                Stamp Bonus (pts)
              </label>
              <input
                id={`${id}-stamp`}
                type="text"
                inputMode="numeric"
                disabled={disabled}
                value={parseIdrInput(draft.stampBonus).toLocaleString('id-ID')}
                onChange={(e) => set({ stampBonus: e.target.value })}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor={`${id}-step`} className={LABEL_CLASS}>
                Rupiah per +1 pt
              </label>
              <input
                id={`${id}-step`}
                type="text"
                inputMode="numeric"
                disabled={disabled}
                value={formatIdr(parseIdrInput(draft.spendStep))}
                onChange={(e) => set({ spendStep: e.target.value })}
                className={INPUT_CLASS}
              />
            </div>
            <label className="flex items-center gap-2 text-xs text-ink sm:col-span-2">
              <input
                type="checkbox"
                checked={draft.noCap}
                disabled={disabled}
                onChange={(e) => set({ noCap: e.target.checked })}
                className="h-4 w-4 accent-brand"
              />
              No spend cap (all spending earns points)
            </label>
          </div>
        )}
      </div>
    </>
  );
};
