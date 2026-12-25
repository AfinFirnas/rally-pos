import React, { useEffect, useId, useRef, useState } from 'react';
import { CameraOff } from 'lucide-react';
import { loadQrScanner, type Html5Qrcode } from '../lib/qrScanner';

interface QrCameraScannerProps {
  /**
   * Called for every decoded QR. Return true to accept it (the camera stops),
   * or false to keep scanning (e.g., after showing a validation message).
   */
  onDecode: (text: string) => boolean;
  /** Sizing classes for the live camera frame (not applied to the error notice). */
  className?: string;
  /** Optional fallback instruction appended to camera error messages. */
  fallbackActionText?: string;
}

const DECODE_COOLDOWN_MS = 1500;
const SCANNER_CONFIG = { fps: 10, qrbox: { width: 220, height: 220 } };
const DEFAULT_FALLBACK_ACTION = 'Enter the code manually below instead.';

function formatCameraError(err: unknown, fallbackActionText: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const prefix = /permission|notallowed|denied/i.test(raw)
    ? 'Camera permission was denied.'
    : 'Camera unavailable on this device.';
  return `${prefix} ${fallbackActionText}`;
}

async function startCameraStream(
  scanner: Html5Qrcode,
  onDecoded: (text: string) => void
): Promise<void> {
  try {
    await scanner.start({ facingMode: 'environment' }, SCANNER_CONFIG, onDecoded, () => {});
  } catch {
    const cameras = await (await loadQrScanner()).getCameras();
    if (!cameras || cameras.length === 0) {
      throw new Error('No camera found on this device.');
    }
    await scanner.start(cameras[0].id, SCANNER_CONFIG, onDecoded, () => {});
  }
}

/**
 * Live camera QR scanner powered by html5-qrcode. Starts with the rear camera,
 * falls back to the first available camera, and always releases the stream on unmount.
 */
export const QrCameraScanner: React.FC<QrCameraScannerProps> = ({
  onDecode,
  className = '',
  fallbackActionText = DEFAULT_FALLBACK_ACTION,
}) => {
  const mountId = `qr-camera-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const onDecodeRef = useRef(onDecode);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(true);

  useEffect(() => {
    onDecodeRef.current = onDecode;
  }, [onDecode]);

  useEffect(() => {
    let cancelled = false;
    let scanner: Html5Qrcode | null = null;
    let lastText = '';
    let lastDecodedAt = 0;

    const stopScanner = async () => {
      const active = scanner;
      scanner = null;
      if (!active) return;
      try {
        if (active.isScanning) await active.stop();
        active.clear();
      } catch {
        // Scanner already stopped or cleared
      }
    };

    const handleDecoded = (text: string) => {
      const now = Date.now();
      if (text === lastText && now - lastDecodedAt < DECODE_COOLDOWN_MS) return;
      lastText = text;
      lastDecodedAt = now;
      if (onDecodeRef.current(text)) {
        void stopScanner();
      }
    };

    const initialize = async () => {
      try {
        const Scanner = await loadQrScanner();
        if (cancelled) return;
        scanner = new Scanner(mountId, false);
        await startCameraStream(scanner, handleDecoded);
        if (cancelled) await stopScanner();
      } catch (err) {
        await stopScanner();
        if (!cancelled) {
          setError(formatCameraError(err, fallbackActionText));
        }
      } finally {
        if (!cancelled) setStarting(false);
      }
    };

    void initialize();

    return () => {
      cancelled = true;
      void stopScanner();
    };
  }, [mountId, fallbackActionText]);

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