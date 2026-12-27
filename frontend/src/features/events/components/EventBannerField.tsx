import React, { useId, useRef } from 'react';
import { ImagePlus, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { BANNER_ACCEPT, BANNER_HINT } from '../eventBanner';
import { EventBannerPreview, type BannerEvent } from './EventBanner';

interface EventBannerFieldProps {
  /** Its current banner is shown; without one, the drawn artwork. */
  event: BannerEvent;
  onPick: (file: File) => void;
  onRemove: () => void;
  busy?: 'uploading' | 'removing' | null;
  error?: string | null;
  disabled?: boolean;
  /** When the choice takes effect. */
  note: string;
}

/** Event Banner in Edit Event and Create Event: preview, upload / replace and remove. */
export const EventBannerField: React.FC<EventBannerFieldProps> = ({
  event,
  onPick,
  onRemove,
  busy = null,
  error = null,
  disabled = false,
  note,
}) => {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const locked = disabled || busy !== null;

  return (
    <section
      aria-labelledby={`${id}-title`}
      aria-busy={busy !== null}
      className="rounded-xl border border-line bg-recess/60 p-3"
    >
      <h3 id={`${id}-title`} className="text-xs font-semibold text-ink-soft">
        Event Banner
      </h3>
      <div className="mt-2 grid gap-3 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)]">
        <div className="relative">
          <EventBannerPreview event={event} className="aspect-video w-full rounded-lg" />
          {busy && (
            <p
              role="status"
              className="absolute inset-0 flex items-center justify-center gap-2 rounded-lg bg-scrim/70 text-xs font-semibold text-on-brand"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {busy === 'uploading' ? 'Uploading…' : 'Removing…'}
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col items-start gap-2">
          <input
            ref={inputRef}
            type="file"
            accept={BANNER_ACCEPT}
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Reset, so picking the same file again still counts as a change.
              e.target.value = '';
              if (file) onPick(file);
            }}
            className="hidden"
            tabIndex={-1}
            aria-hidden="true"
            data-testid="event-banner-file"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={locked}
              aria-describedby={`${id}-hint`}
              className="tm-btn-secondary min-h-[44px] px-3 text-xs"
            >
              {event.banner_url ? (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              ) : (
                <ImagePlus className="h-4 w-4" aria-hidden="true" />
              )}
              {event.banner_url ? 'Replace Banner' : 'Upload Banner'}
            </button>
            {event.banner_url && (
              <button
                type="button"
                onClick={onRemove}
                disabled={locked}
                className="tm-btn-ghost min-h-[44px] px-3 text-xs"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                Remove Banner
              </button>
            )}
          </div>
          <p id={`${id}-hint`} className="text-[11px] leading-snug text-ink-muted">
            {BANNER_HINT}
          </p>
          <p className="text-[11px] leading-snug text-ink-muted">{note}</p>
          {error && (
            <p role="alert" className="text-xs font-semibold text-danger [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
        </div>
      </div>
    </section>
  );
};
