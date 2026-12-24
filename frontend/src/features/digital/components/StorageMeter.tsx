import React from 'react';
import { formatBytes } from '../photoRules';

interface StorageMeterProps {
  label: string;
  usedBytes: number;
  limitBytes: number;
  /** Shown under the bar. */
  note?: React.ReactNode;
}

/** Used / total storage. Turns amber from 80 % and red once full. */
export const StorageMeter: React.FC<StorageMeterProps> = ({ label, usedBytes, limitBytes, note }) => {
  const share = limitBytes > 0 ? Math.min(1, usedBytes / limitBytes) : 1;
  const percent = usedBytes > 0 ? Math.max(1, Math.round(share * 100)) : 0;
  const tone = share >= 0.98 ? 'bg-danger' : share >= 0.8 ? 'bg-warning' : 'bg-brand';
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
        <span className="font-semibold text-ink">{label}</span>
        <span className="tabular-nums text-ink-muted">
          <span className="font-semibold text-ink">{formatBytes(usedBytes)}</span> of {formatBytes(limitBytes)}
        </span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={`${formatBytes(usedBytes)} of ${formatBytes(limitBytes)} used`}
        className="mt-1.5 h-2 overflow-hidden rounded-full border border-line bg-recess"
      >
        <div className={`h-full rounded-full transition-[width] duration-300 ${tone}`} style={{ width: `${percent}%` }} />
      </div>
      {note && <p className="mt-1.5 text-[11px] text-ink-muted">{note}</p>}
    </div>
  );
};
