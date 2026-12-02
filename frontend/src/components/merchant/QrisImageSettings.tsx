import React, { useState } from 'react';
import { QrCode, Trash2, Upload } from 'lucide-react';
import {
  isAcceptableQrisImage,
  loadQrisImage,
  MAX_QRIS_IMAGE_BYTES,
  saveQrisImage,
} from '../../lib/qrisImage';

interface QrisImageSettingsProps {
  /** Global brand (tenants.id): one QRIS code per brand, reused at every event. */
  tenantId: string;
}

/**
 * Static QRIS image shown in the POS "Awaiting QRIS Payment" step.
 * Stored on this device only (no database column yet).
 */
export const QrisImageSettings: React.FC<QrisImageSettingsProps> = ({ tenantId }) => {
  const [imageUrl, setImageUrl] = useState<string | null>(() => loadQrisImage(tenantId));
  const [linkInput, setLinkInput] = useState('');
  const [error, setError] = useState<string | null>(null);

  const store = (value: string | null) => {
    if (value !== null && !isAcceptableQrisImage(value)) {
      setError('Use an https:// image link or upload a PNG / JPG.');
      return;
    }
    if (!saveQrisImage(tenantId, value)) {
      setError('This browser blocked saving the image (storage full or private mode).');
      return;
    }
    setError(null);
    setImageUrl(value);
    setLinkInput('');
  };

  const handleUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Please choose an image file.');
      return;
    }
    if (file.size > MAX_QRIS_IMAGE_BYTES) {
      setError('Image is too large (max 1.5 MB). Try a smaller screenshot.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => store(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => setError('Could not read that image.');
    reader.readAsDataURL(file);
  };

  return (
    <div className="mt-5 space-y-2 rounded-xl border border-line bg-recess p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <QrCode className="h-3.5 w-3.5" />
          QRIS Payment Image
        </p>
        <span className="text-[10px] text-ink-dim">Saved on this device</span>
      </div>
      <p className="text-[11px] text-ink-muted">
        Shown to visitors in the POS &ldquo;Awaiting QRIS Payment&rdquo; step.
      </p>

      {imageUrl ? (
        <div className="flex items-center gap-3">
          <img
            src={imageUrl}
            alt="Your QRIS code"
            className="h-20 w-20 rounded-lg bg-white object-contain p-1"
          />
          <button
            type="button"
            onClick={() => store(null)}
            className="inline-flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-[11px] font-semibold text-ink-muted hover:border-danger/40 hover:text-danger"
          >
            <Trash2 className="h-3 w-3" />
            Remove
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex min-h-[36px] flex-1 cursor-pointer items-center justify-center gap-1 rounded-lg border border-line bg-raised px-2.5 py-1.5 text-[11px] font-semibold text-ink hover:border-line-strong sm:min-h-0 sm:flex-none">
            <Upload className="h-3 w-3" />
            Upload image
            <input type="file" accept="image/*" onChange={handleUpload} className="hidden" />
          </label>
          <input
            type="url"
            value={linkInput}
            onChange={(e) => setLinkInput(e.target.value)}
            placeholder="or paste https:// link"
            aria-label="QRIS image link"
            className="tm-input order-first w-full min-w-0 flex-none rounded-lg px-2.5 py-2 text-xs sm:order-none sm:w-auto sm:flex-1 sm:py-1.5 sm:text-[11px]"
          />
          <button
            type="button"
            disabled={!linkInput.trim()}
            onClick={() => store(linkInput)}
            className="min-h-[36px] flex-1 rounded-lg bg-brand px-2.5 py-1.5 text-[11px] font-semibold text-on-brand hover:bg-brand-hover disabled:opacity-40 sm:min-h-0 sm:flex-none"
          >
            Save
          </button>
        </div>
      )}
      {error && <p className="text-[11px] font-medium text-danger">{error}</p>}
    </div>
  );
};
