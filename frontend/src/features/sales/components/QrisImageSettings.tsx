import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Camera, CameraOff, ChevronDown, QrCode, Trash2, Upload, Zap } from 'lucide-react';
import {
  isAcceptableQrisImage,
  loadQrisImage,
  MAX_QRIS_IMAGE_BYTES,
  saveQrisImage,
} from '../../../lib/qrisImage';
import { loadQrScanner, type Html5Qrcode } from '../../../lib/qrScanner';
import { normalizeQrisInput, parseQris } from '../qris';

interface QrisImageSettingsProps {
  /** Global brand (tenants.id): one QRIS code per brand, reused at every event. */
  tenantId: string;
  /** Brand's stored static EMVCo QRIS string (tenants.qris_payload). */
  qrisPayload: string | null | undefined;
  /** Persist the QRIS string on the brand ("" / null removes it). Throws on 422. */
  onSavePayload: (payload: string | null) => Promise<void>;
}

/**
 * QRIS for the POS "Awaiting QRIS Payment" step.
 *
 * The image stays device-local (the fallback shown exactly as before). Its
 * EMVCo string is decoded client-side and saved on the brand so the POS can
 * render a Dynamic QRIS with the cart total pre-filled. The string can also be
 * pasted or scanned with the camera when the image can't be decoded.
 */
export const QrisImageSettings: React.FC<QrisImageSettingsProps> = ({
  tenantId,
  qrisPayload,
  onSavePayload,
}) => {
  const [imageUrl, setImageUrl] = useState<string | null>(() => loadQrisImage(tenantId));
  const [linkInput, setLinkInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [payloadInput, setPayloadInput] = useState('');
  const [payloadError, setPayloadError] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const cameraRef = useRef<Html5Qrcode | null>(null);
  /** Counts starts and stops, so a start that was stopped while it waited gives up. */
  const cameraRun = useRef(0);

  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const fileScanMountId = `qris-file-scan-${reactId}`;
  const cameraMountId = `qris-camera-scan-${reactId}`;
  const advancedPanelId = `qris-advanced-${reactId}`;

  const parsedStored = useMemo(() => (qrisPayload ? parseQris(qrisPayload) : null), [qrisPayload]);
  const storedReady = parsedStored?.ok === true;

  const savePayload = useCallback(
    async (raw: string | null, source: string): Promise<boolean> => {
      if (raw === null) {
        setBusy(true);
        try {
          await onSavePayload(null);
          setNotice('Dynamic QRIS removed. The POS shows the uploaded image only.');
          return true;
        } catch (err) {
          setPayloadError(err instanceof Error ? err.message : 'Could not remove the QRIS string.');
          return false;
        } finally {
          setBusy(false);
        }
      }
      const normalized = normalizeQrisInput(raw);
      const parsed = parseQris(normalized);
      if (!parsed.ok) {
        setPayloadError(parsed.error);
        return false;
      }
      setBusy(true);
      setPayloadError(null);
      try {
        await onSavePayload(normalized);
        setNotice(`${source}: Dynamic Amount QRIS ready for ${parsed.merchantName}.`);
        setPayloadInput('');
        return true;
      } catch (err) {
        setPayloadError(err instanceof Error ? err.message : 'Could not save the QRIS string.');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onSavePayload]
  );

  const store = (value: string | null) => {
    if (value !== null && !isAcceptableQrisImage(value)) {
      setError('Use an https:// image link or upload a PNG / JPG.');
      return false;
    }
    if (!saveQrisImage(tenantId, value)) {
      setError('This browser blocked saving the image (storage full or private mode).');
      return false;
    }
    setError(null);
    setImageUrl(value);
    setLinkInput('');
    return true;
  };

  /** Read the EMVCo string out of an uploaded QRIS image (no network). */
  const decodeImageFile = async (file: File) => {
    let scanner: Html5Qrcode | null = null;
    try {
      scanner = new (await loadQrScanner())(fileScanMountId, false);
      const text = await scanner.scanFile(file, false);
      const parsed = parseQris(normalizeQrisInput(text));
      if (!parsed.ok) {
        setAdvancedOpen(true);
        setPayloadError(
          `The image's QR is not a valid QRIS string (${parsed.error}) Paste the string below to enable dynamic amounts.`
        );
        return;
      }
      await savePayload(text, 'Decoded from image');
    } catch {
      setAdvancedOpen(true);
      setPayloadError(
        'Could not read a QR from this image. The image still works as a static QR; paste or scan the QRIS string below for dynamic amounts.'
      );
    } finally {
      try {
        scanner?.clear();
      } catch {
        // nothing rendered
      }
    }
  };

  const handleUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setNotice(null);
    setPayloadError(null);
    if (!file.type.startsWith('image/')) {
      setError('Please choose an image file.');
      return;
    }
    if (file.size > MAX_QRIS_IMAGE_BYTES) {
      setError('Image is too large (max 1.5 MB). Try a smaller screenshot.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (store(typeof reader.result === 'string' ? reader.result : null)) {
        void decodeImageFile(file);
      }
    };
    reader.onerror = () => setError('Could not read that image.');
    reader.readAsDataURL(file);
  };

  const stopCamera = useCallback(async () => {
    const scanner = cameraRef.current;
    cameraRef.current = null;
    setCameraActive(false);
    if (!scanner) return;
    try {
      if (scanner.isScanning) await scanner.stop();
      scanner.clear();
    } catch {
      // already stopped
    }
  }, []);

  useEffect(
    () => () => {
      void stopCamera();
    },
    [stopCamera]
  );

  const startCamera = async () => {
    setPayloadError(null);
    setCameraActive(true);
    const run = (cameraRun.current += 1);
    await new Promise((resolve) => window.setTimeout(resolve, 40));
    try {
      const Scanner = await loadQrScanner();
      if (run !== cameraRun.current) return;
      const scanner = new Scanner(cameraMountId, false);
      cameraRef.current = scanner;
      const onDecoded = (text: string) => {
        void stopCamera();
        setPayloadInput(normalizeQrisInput(text));
        void savePayload(text, 'Scanned');
      };
      const config = { fps: 10, qrbox: { width: 220, height: 220 } };
      try {
        await scanner.start({ facingMode: 'environment' }, config, onDecoded, () => {});
      } catch {
        const cameras = await Scanner.getCameras();
        if (!cameras || cameras.length === 0) throw new Error('No camera device detected on this browser.');
        await scanner.start(cameras[0].id, config, onDecoded, () => {});
      }
    } catch (err) {
      await stopCamera();
      setPayloadError(
        err instanceof Error ? err.message : 'Camera unavailable. Paste the QRIS string instead.'
      );
    }
  };

  return (
    <div className="mt-5 space-y-2 rounded-xl border border-line bg-recess p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
          <QrCode className="h-3.5 w-3.5" />
          QRIS Payment
        </p>
        <span className="text-[10px] text-ink-dim">Image saved on this device</span>
      </div>
      <p className="text-[11px] text-ink-muted">
        Shown to visitors in the POS &ldquo;Awaiting QRIS Payment&rdquo; step.
      </p>

      {storedReady && parsedStored?.ok && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p
            role="status"
            className="inline-flex min-w-0 items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-[11px] font-semibold text-accent-strong"
          >
            <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">Dynamic Amount QRIS Ready · {parsedStored.merchantName}</span>
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void savePayload(null, 'Removed')}
            className="text-[11px] font-semibold text-ink-muted underline-offset-2 hover:text-danger hover:underline disabled:opacity-60"
          >
            Remove string
          </button>
        </div>
      )}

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
            Remove image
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
            className="tm-disabled min-h-[36px] flex-1 rounded-lg bg-brand px-2.5 py-1.5 text-[11px] font-semibold text-on-brand hover:bg-brand-hover sm:min-h-0 sm:flex-none"
          >
            Save
          </button>
        </div>
      )}
      {error && <p className="text-[11px] font-medium text-danger">{error}</p>}
      {busy && <p className="text-[11px] text-ink-muted">Reading QRIS…</p>}
      {notice && !busy && (
        <p role="status" className="text-[11px] font-medium text-ink">
          {notice}
        </p>
      )}

      {/* Expandable: paste or camera-scan the raw EMVCo string */}
      <button
        type="button"
        aria-expanded={advancedOpen}
        aria-controls={advancedPanelId}
        onClick={() => setAdvancedOpen((v) => !v)}
        className="inline-flex items-center gap-1 text-[11px] font-semibold text-brand-highlight"
      >
        <ChevronDown
          className={`h-3 w-3 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
        {storedReady ? 'Replace QRIS string (paste or scan)' : 'Paste or scan QRIS string'}
      </button>
      {advancedOpen && (
        <div id={advancedPanelId} className="space-y-2">
          <textarea
            value={payloadInput}
            onChange={(e) => {
              setPayloadInput(e.target.value);
              setPayloadError(null);
            }}
            rows={3}
            spellCheck={false}
            aria-label="QRIS string"
            placeholder="000201010211…6304XXXX"
            className="tm-input w-full rounded-lg px-2.5 py-2 font-mono text-[11px]"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!payloadInput.trim() || busy}
              onClick={() => void savePayload(payloadInput, 'Saved')}
              className="tm-disabled min-h-[36px] rounded-lg bg-brand px-3 py-1.5 text-[11px] font-semibold text-on-brand hover:bg-brand-hover sm:min-h-0"
            >
              Save QRIS string
            </button>
            <button
              type="button"
              onClick={() => (cameraActive ? void stopCamera() : void startCamera())}
              className="tm-btn-secondary min-h-[36px] px-3 py-1.5 text-[11px] sm:min-h-0"
            >
              {cameraActive ? (
                <>
                  <CameraOff className="h-3 w-3" />
                  Stop camera
                </>
              ) : (
                <>
                  <Camera className="h-3 w-3" />
                  Scan with camera
                </>
              )}
            </button>
          </div>
          {cameraActive && (
            <div className="overflow-hidden rounded-xl border border-line-strong bg-black">
              <div id={cameraMountId} className="w-full" />
            </div>
          )}
        </div>
      )}
      {payloadError && (
        <p role="alert" className="text-[11px] font-medium text-danger">
          {payloadError}
        </p>
      )}
      {/* Off-screen mount the file decoder draws its working canvas into. */}
      <div id={fileScanMountId} className="hidden" aria-hidden="true" />
    </div>
  );
};
