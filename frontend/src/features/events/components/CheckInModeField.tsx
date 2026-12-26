import React from 'react';
import type { CheckInMode } from '../../../types/types';

export const CHECK_IN_MODE_LABELS: Record<CheckInMode, string> = {
  open: 'Open entry',
  ticket_required: 'Ticket required',
};

const OPTIONS: ReadonlyArray<{ mode: CheckInMode; detail: string }> = [
  {
    mode: 'open',
    detail: 'Recommended. Buyers join and rank with their first purchase, no check-in. A ticket only adds a badge.',
  },
  {
    mode: 'ticket_required',
    detail: 'Visitors check in with an Event Ticket Code before booths can credit a sale to them.',
  },
];

/** Who may earn stamps and rank at an event. */
export const CheckInModeField: React.FC<{
  value: CheckInMode;
  onChange: (mode: CheckInMode) => void;
  /** Radio group name: unique per form on the page. */
  name: string;
  disabled?: boolean;
}> = ({ value, onChange, name, disabled }) => (
  <fieldset disabled={disabled} className="min-w-0">
    <legend className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
      Visitor Entry
    </legend>
    <div className="grid gap-2 sm:grid-cols-2">
      {OPTIONS.map(({ mode, detail }) => (
        <label
          key={mode}
          className={`flex min-h-[44px] cursor-pointer items-start gap-2 rounded-xl border p-3 text-xs transition ${
            value === mode ? 'border-line-strong bg-raised' : 'border-line bg-recess hover:border-line-strong'
          } ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}
        >
          <input
            type="radio"
            name={name}
            checked={value === mode}
            onChange={() => onChange(mode)}
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span className="min-w-0">
            <span className="block font-semibold text-ink">{CHECK_IN_MODE_LABELS[mode]}</span>
            <span className="mt-0.5 block text-[11px] leading-snug text-ink-muted">{detail}</span>
          </span>
        </label>
      ))}
    </div>
  </fieldset>
);
