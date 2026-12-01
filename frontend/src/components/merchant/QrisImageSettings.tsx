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
    <div className="mt-5 space-y-2 rounded-xl border border-sky-500/30 bg-slate-950/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-bold text-sky-200">
          <QrCode className="h-3.5 w-3.5" />
          QRIS Payment Image
        </p>
        <span className="text-[10px] text-slate-500">Saved on this device</span>
      </div>
      <p className="text-[11px] text-slate-400">
        Shown to buyers in the POS &ldquo;Awaiting QRIS Payment&rdquo; step.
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
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 hover:bg-slate-800"
          >
            <Trash2 className="h-3 w-3" />
            Remove
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/20">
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
            className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-white placeholder-slate-500"
          />
          <button
            type="button"
            disabled={!linkInput.trim()}
            onClick={() => store(linkInput)}
            className="rounded-lg bg-sky-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-sky-500 disabled:opacity-40"
          >
            Save
          </button>
        </div>
      )}
      {error && <p className="text-[11px] font-medium text-rose-300">{error}</p>}
    </div>
  );
};
