import React, { useCallback, useRef, useState } from 'react';
import { ImagePlus, Loader2, RefreshCw, X } from 'lucide-react';
import { cropImageToSquareDataUrl } from '../lib/squareImage';

/**
 * Hidden file input + the crop/compress step shared by every 1:1 photo
 * control. `pick()` opens the file dialog; the cropped data URL is handed to
 * `onPicked`. Errors are user-facing strings.
 */
export function useSquareImageFile(onPicked: (dataUrl: string) => void | Promise<void>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset so picking the same file again still fires onChange.
      e.target.value = '';
      if (!file) return;
      setError(null);
      setProcessing(true);
      try {
        await onPicked(await cropImageToSquareDataUrl(file));
      } catch (err) {
        setError(err instanceof Error && err.message ? err.message : 'Could not use that image.');
      } finally {
        setProcessing(false);
      }
    },
    [onPicked]
  );

  const input = (
    <input
      ref={inputRef}
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif"
      onChange={(e) => void handleChange(e)}
      className="hidden"
      tabIndex={-1}
      aria-hidden="true"
    />
  );

  return {
    input,
    pick: () => inputRef.current?.click(),
    processing,
    error,
    setError,
  };
}

interface SquareImagePickerProps {
  /** Current image (data URL / link) or null for none. */
  value: string | null;
  onChange: (next: string | null) => void;
  /** Accessible name of the thing the photo belongs to, e.g. "Sticker Pack". */
  label: string;
  disabled?: boolean;
  /** Thumbnail size classes. */
  sizeClassName?: string;
  /** Surface error messages to the parent instead of inline. */
  onError?: (message: string | null) => void;
}

/**
 * Compact 1:1 photo control: a square thumbnail that opens the file picker,
 * plus a small remove button when an image is set. Used for catalog items.
 */
export const SquareImagePicker: React.FC<SquareImagePickerProps> = ({
  value,
  onChange,
  label,
  disabled = false,
  sizeClassName = 'h-10 w-10',
  onError,
}) => {
  const { input, pick, processing, error } = useSquareImageFile((dataUrl) => {
    onError?.(null);
    onChange(dataUrl);
  });
  React.useEffect(() => {
    if (error) onError?.(error);
  }, [error, onError]);

  const busy = disabled || processing;

  return (
    <div className="relative shrink-0">
      {input}
      <button
        type="button"
        onClick={pick}
        disabled={busy}
        title={value ? `Replace photo for ${label}` : `Add a 1:1 photo for ${label}`}
        aria-label={value ? `Replace photo for ${label}` : `Add photo for ${label}`}
        className={`group relative flex items-center justify-center overflow-hidden rounded-lg border transition disabled:cursor-not-allowed disabled:opacity-60 ${sizeClassName} ${
          value
            ? 'border-line bg-surface hover:border-line-strong'
            : 'border-dashed border-line-strong bg-recess text-ink-dim hover:border-ink-dim hover:text-ink-muted'
        }`}
      >
        {processing ? (
          <Loader2 className="h-4 w-4 animate-spin text-ink-muted" />
        ) : value ? (
          <>
            <img src={value} alt="" className="h-full w-full object-cover" draggable={false} />
            <span className="absolute inset-0 hidden items-center justify-center bg-scrim/60 group-hover:flex group-focus-visible:flex">
              <RefreshCw className="h-3.5 w-3.5 text-on-brand" />
            </span>
          </>
        ) : (
          <ImagePlus className="h-4 w-4" />
        )}
      </button>
      {value && !busy && (
        <button
          type="button"
          onClick={() => onChange(null)}
          title={`Remove photo for ${label}`}
          aria-label={`Remove photo for ${label}`}
          className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-line bg-overlay text-ink-muted transition hover:border-danger/60 hover:text-danger"
        >
          <X className="h-3 w-3" />
        </button>
      )}
      {!onError && error && (
        <p role="alert" className="mt-1 max-w-[12rem] text-[11px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
};
