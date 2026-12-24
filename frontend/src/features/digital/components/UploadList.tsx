import React from 'react';
import { AlertCircle, CheckCircle2, Loader2, RotateCcw, X } from 'lucide-react';
import { formatBytes } from '../photoRules';
import type { UploadItem } from '../uploadQueue';

interface UploadListProps {
  items: readonly UploadItem[];
  onRetry: (key: number) => void;
  onRemove: (key: number) => void;
  onClearFinished: () => void;
}

const STATUS_TEXT = {
  waiting: 'Waiting',
  preparing: 'Preparing preview...',
  uploading: 'Uploading',
  done: 'Uploaded',
  failed: 'Failed',
} as const;

const iconButton =
  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-ink-muted transition hover:bg-raised hover:text-ink';

/** One row with a progress bar per file. */
export const UploadList: React.FC<UploadListProps> = ({ items, onRetry, onRemove, onClearFinished }) => {
  if (items.length === 0) return null;
  const done = items.filter((i) => i.status === 'done').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const running = items.length - done - failed;
  return (
    <div className="rounded-xl border border-line bg-recess">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-2">
        <p role="status" className="text-xs font-semibold tabular-nums text-ink">
          {running > 0 ? `Uploading ${done} / ${items.length - failed}` : `${done} uploaded`}
          {failed > 0 && <span className="text-danger"> &middot; {failed} failed</span>}
        </p>
        {done + failed > 0 && (
          <button type="button" onClick={onClearFinished} className="min-h-[32px] px-1 text-xs font-semibold text-ink-muted hover:text-ink">
            Clear finished
          </button>
        )}
      </div>
      <ul className="max-h-72 divide-y divide-line overflow-y-auto">
        {items.map((item) => {
          const percent = Math.round(item.progress * 100);
          return (
            <li key={item.key} className="flex items-center gap-2.5 px-3.5 py-2">
              {item.status === 'done' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-money" aria-hidden="true" />
              ) : item.status === 'failed' ? (
                <AlertCircle className="h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
              ) : (
                <Loader2
                  className={`h-4 w-4 shrink-0 text-ink-muted ${item.status === 'waiting' ? 'opacity-40' : 'animate-spin'}`}
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="truncate font-medium text-ink">{item.name}</span>
                  <span className="shrink-0 tabular-nums text-ink-muted">
                    {item.status === 'uploading' ? `${percent}%` : formatBytes(item.sizeBytes)}
                  </span>
                </div>
                {item.error ? (
                  <p className="mt-0.5 text-[11px] text-ink-muted">{item.error}</p>
                ) : (
                  <div
                    role="progressbar"
                    aria-label={`${item.name}: ${STATUS_TEXT[item.status]}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    className="mt-1.5 h-1 overflow-hidden rounded-full bg-idle"
                  >
                    <div className="h-full rounded-full bg-brand transition-[width]" style={{ width: `${percent}%` }} />
                  </div>
                )}
              </div>
              {item.canRetry && (
                <button type="button" onClick={() => onRetry(item.key)} className={iconButton} aria-label={`Retry ${item.name}`}>
                  <RotateCcw className="h-4 w-4" />
                </button>
              )}
              {item.status !== 'done' && (
                <button
                  type="button"
                  onClick={() => onRemove(item.key)}
                  className={iconButton}
                  aria-label={`${item.status === 'failed' ? 'Dismiss' : 'Cancel'} ${item.name}`}
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
};
