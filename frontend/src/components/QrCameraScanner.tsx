import React, { useEffect, useId, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { CameraOff } from 'lucide-react';

interface QrCameraScannerProps {
  /**
   * Called for every decoded QR. Return true to accept it (the camera stops),
   * false to keep scanning, e.g. after showing "wrong kind of QR".
   */
  onDecode: (text: string) => boolean;
  /** Sizing for the live camera frame (not applied to the fallback notice). */
  className?: string;
}

/**
 * Live camera QR scanner on html5-qrcode (the library the POS and QRIS setup
 * already use). Starts on mount with the rear camera, falls back to the first
 * camera, and always releases the camera on unmount.
 */
export const QrCameraScanner: React.FC<QrCameraScannerProps> = ({ onDecode, className = '' }) => {
  const mountId = `qr-camera-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const onDecodeRef = useRef(onDecode);
  onDecodeRef.current = onDecode;
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);

  useEffect(() => {
    let cancelled = false;
    let scanner: Html5Qrcode | null = null;
    let lastText = '';
    let lastAt = 0;

    const stop = async () => {
      const s = scanner;
      scanner = null;
      if (!s) return;
      try {
        if (s.isScanning) await s.stop();
        s.clear();
      } catch {
        // already stopped
      }
    };

    const handleDecoded = (text: string) => {
      // The library fires ~10x/s while the same QR stays in frame.
      const now = Date.now();
      if (text === lastText && now - lastAt < 1500) return;
      lastText = text;
      lastAt = now;
      if (onDecodeRef.current(text)) void stop();
    };

    const start = async () => {
      try {
        scanner = new Html5Qrcode(mountId, false);
        const config = { fps: 10, qrbox: { width: 220, height: 220 } };
        try {
          await scanner.start({ facingMode: 'environment' }, config, handleDecoded, () => {});
        } catch {
          const cameras = await Html5Qrcode.getCameras();
          if (!cameras || cameras.length === 0) throw new Error('No camera found on this device.');
          if (!scanner) return;
          await scanner.start(cameras[0].id, config, handleDecoded, () => {});
        }
        if (cancelled) await stop();
      } catch (err) {
        await stop();
        if (!cancelled) {
          const raw = err instanceof Error ? err.message : String(err);
          setError(
            /permission|notallowed|denied/i.test(raw)
              ? 'Camera permission was denied. Paste the claim link below instead.'
              : 'Camera unavailable on this device. Paste the claim link below instead.'
          );
        }
      } finally {
        if (!cancelled) setStarting(false);
      }
    };

    void start();
    return () => {
      cancelled = true;
      void stop();
    };
  }, [mountId]);

  if (error) {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-xl border border-line bg-recess px-3.5 py-3 text-xs text-ink-muted"
      >
        <CameraOff className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span>{error}</span>
      </div>
    );
  }

  return (
    <div className={`relative overflow-hidden rounded-xl border border-line-strong bg-black ${className}`}>
      <div id={mountId} className="w-full" />
      {starting && (
        <p className="absolute inset-0 flex items-center justify-center text-xs font-medium text-white/80">
          Starting camera…
        </p>
      )}
    </div>
  );
};
