import React, { useRef, useState } from 'react';
import { ImageUp } from 'lucide-react';
import { BYTES_PER_MB, type StorageUsage } from '../digitalContracts';
import { PHOTO_ACCEPT } from '../photoRules';

interface PhotoDropzoneProps {
  usage: StorageUsage;
  /** Photos in the album plus the ones still uploading. */
  photoCount: number;
  optimize: boolean;
  onOptimizeChange: (on: boolean) => void;
  onFiles: (files: File[]) => void;
}

export const PhotoDropzone: React.FC<PhotoDropzoneProps> = ({
  usage,
  photoCount,
  optimize,
  onOptimizeChange,
  onFiles,
}) => {
  const [dragging, setDragging] = useState(false);
  // dragenter / dragleave also fire for every child element.
  const depth = useRef(0);
  const free = Math.max(0, usage.max_photos_per_album - photoCount);
  const full = free === 0;

  const take = (list: FileList | null) => {
    if (list && list.length > 0) onFiles(Array.from(list));
  };

  return (
    <div className="space-y-3">
      <label
        onDragEnter={(e) => {
          e.preventDefault();
          depth.current += 1;
          setDragging(true);
        }}
        onDragLeave={() => {
          depth.current -= 1;
          if (depth.current <= 0) setDragging(false);
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          depth.current = 0;
          setDragging(false);
          if (!full) take(e.dataTransfer.files);
        }}
        className={`flex flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed px-4 py-7 text-center transition focus-within:border-brand ${
          full
            ? 'cursor-not-allowed border-line bg-recess/60'
            : dragging
              ? 'cursor-copy border-brand bg-brand/10'
              : 'cursor-pointer border-line-strong bg-recess hover:border-brand'
        }`}
      >
        <ImageUp className="mb-1 h-6 w-6 text-ink-muted" aria-hidden="true" />
        <span className="text-sm font-semibold text-ink">
          {full ? 'This album is full' : dragging ? 'Drop to upload' : 'Drop photos here, or choose files'}
        </span>
        <span className="text-xs text-ink-muted">
          JPG, PNG or WebP &middot; up to {Math.floor(usage.max_photo_bytes / BYTES_PER_MB)} MB each &middot; {free} of{' '}
          {usage.max_photos_per_album} places left
        </span>
        <input
          type="file"
          multiple
          accept={PHOTO_ACCEPT}
          disabled={full}
          onChange={(e) => {
            take(e.target.files);
            e.target.value = '';
          }}
          className="sr-only"
        />
      </label>

      <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-recess px-3.5 py-3">
        <input
          type="checkbox"
          role="switch"
          checked={optimize}
          onChange={(e) => onOptimizeChange(e.target.checked)}
          className="peer sr-only"
        />
        <span
          aria-hidden="true"
          className={`relative mt-0.5 h-6 w-10 shrink-0 rounded-full border transition peer-focus-visible:ring-2 peer-focus-visible:ring-brand/60 ${
            optimize ? 'border-brand bg-brand' : 'border-line-strong bg-idle'
          }`}
        >
          <span
            className={`absolute left-0.5 top-0.5 h-[18px] w-[18px] rounded-full bg-white shadow transition-transform ${
              optimize ? 'translate-x-4' : ''
            }`}
          />
        </span>
        <span className="min-w-0">
          <span className="block text-xs font-semibold text-ink">
            Smart HD Optimize (4&times; faster upload &amp; 3&times; more albums)
          </span>
          <span className="mt-0.5 block text-[11px] text-ink-muted">
            {optimize
              ? 'JPG and PNG photos become high-quality JPGs, up to 6000 px. Camera data is left out.'
              : 'Off: buyers get your untouched originals, including camera data such as location.'}
          </span>
        </span>
      </label>
    </div>
  );
};
