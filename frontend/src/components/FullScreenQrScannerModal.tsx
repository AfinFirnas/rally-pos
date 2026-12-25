import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, CameraOff, Image as ImageIcon, X, Zap, ZapOff } from 'lucide-react';
import { loadQrScanner, type Html5Qrcode } from '../lib/qrScanner';

interface FullScreenQrScannerModalProps {
  isOpen: boolean;
  title: string;
  onClose: () => void;
  /**
   * Called for every decoded QR (camera or uploaded image). Return null to
   * accept it (the caller should then close the scanner), or an error message
   * to show while scanning continues.
   */
  onDecode: (text: string) => string | null;
}

const NO_QR_IN_IMAGE = 'No QR code found in that image. Try a clearer photo.';
const REPEAT_COOLDOWN_MS = 2000;

type CameraState = 'starting' | 'live' | 'unavailable';

function isTouchDevice(): boolean {
  return (
    window.matchMedia?.('(pointer: coarse)').matches ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  );
}

async function startCamera(scanner: Html5Qrcode, onText: (text: string) => void): Promise<boolean> {
  // No qrbox: the whole frame is decoded and the library draws no shading.
  const config = { fps: 10 };
  try {
    await scanner.start({ facingMode: 'environment' }, config, onText, () => {});
    return true; // rear camera
  } catch {
    const cameras = await (await loadQrScanner()).getCameras();
    if (!cameras?.length) throw new Error('No camera found on this device.');
    await scanner.start(cameras[0].id, config, onText, () => {});
    return false;
  }
}

function supportsTorch(scanner: Html5Qrcode): boolean {
  try {
    return scanner.getRunningTrackCameraCapabilities().torchFeature().isSupported();
  } catch {
    return false;
  }
}

const RoundAction: React.FC<{
  label: string;
  active?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ label, active, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-pressed={active}
    className="flex min-w-[72px] flex-col items-center gap-1.5 text-xs font-semibold text-white"
  >
    <span
      className={`flex h-14 w-14 items-center justify-center rounded-full shadow-lg transition active:scale-95 ${
        active ? 'bg-gold text-on-gold' : 'bg-white text-slate-900'
      }`}
    >
      {children}
    </span>
    {label}
  </button>
);

const ScannerScreen: React.FC<Omit<FullScreenQrScannerModalProps, 'isOpen'>> = ({
  title,
  onClose,
  onDecode,
}) => {
  const baseId = `fs-qr-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const fileMountId = `${baseId}-file`;

  const rootRef = useRef<HTMLDivElement>(null);
  const cameraHostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const onDecodeRef = useRef(onDecode);
  const onCloseRef = useRef(onClose);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const releaseCameraRef = useRef<() => void>(() => {});
  const torchOnRef = useRef(false);
  const acceptedRef = useRef(false);

  const [camera, setCamera] = useState<CameraState>('starting');
  const [cameraMessage, setCameraMessage] = useState('');
  const [torchAvailable, setTorchAvailable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  onDecodeRef.current = onDecode;
  onCloseRef.current = onClose;

  /** Single entry point for camera and upload results; accepts only once. */
  const submit = (text: string): void => {
    if (acceptedRef.current) return;
    const problem = onDecodeRef.current(text);
    if (problem) {
      setError(problem);
      return;
    }
    acceptedRef.current = true;
    releaseCameraRef.current();
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  // Camera lifecycle. Each run gets its own mount node so a start that is still
  // waiting on the permission prompt can finish and be stopped on its own.
  useEffect(() => {
    const host = cameraHostRef.current;
    if (!host) return;
    const mount = document.createElement('div');
    mount.id = `${baseId}-camera-${Math.random().toString(36).slice(2, 8)}`;
    mount.className = 'tm-scanner-feed';
    host.appendChild(mount);

    let scanner: Html5Qrcode | null = null;
    let started = false;
    let released = false;
    let lastText = '';
    let lastAt = 0;

    const stop = async () => {
      const active = scanner;
      scanner = null;
      scannerRef.current = null;
      if (active) {
        try {
          if (torchOnRef.current) {
            torchOnRef.current = false;
            await active.getRunningTrackCameraCapabilities().torchFeature().apply(false);
          }
        } catch {
          // Stopping the track below switches the torch off anyway.
        }
        try {
          // Not `active.isScanning`: that only turns true once the video is
          // playing, so an early close would leave the camera running.
          if (started) await active.stop();
          active.clear();
        } catch {
          // Already stopped or cleared.
        }
      }
      mount.remove();
    };

    const release = () => {
      if (released) return;
      released = true;
      if (started) {
        void stop();
      } else {
        // Keep the node in the document until start() settles, or the video
        // never begins playing and its stream cannot be stopped.
        mount.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:240px';
        document.body.appendChild(mount);
      }
    };
    releaseCameraRef.current = release;

    const handleText = (text: string) => {
      if (released) return;
      const now = Date.now();
      if (text === lastText && now - lastAt < REPEAT_COOLDOWN_MS) return;
      lastText = text;
      lastAt = now;
      submitRef.current(text);
    };

    const start = async () => {
      try {
        const Scanner = await loadQrScanner();
        if (released) {
          await stop();
          return;
        }
        scanner = new Scanner(mount.id, false);
        const isRear = await startCamera(scanner, handleText);
        started = true;
        if (released) {
          await stop();
          return;
        }
        scannerRef.current = scanner;
        setCamera('live');
        setTorchAvailable(isRear && isTouchDevice() && supportsTorch(scanner));
      } catch (err) {
        await stop();
        if (released) return;
        const raw = err instanceof Error ? err.message : String(err);
        setCameraMessage(
          /permission|notallowed|denied/i.test(raw)
            ? 'Camera permission was denied.'
            : 'Camera unavailable on this device.'
        );
        setCamera('unavailable');
      }
    };
    void start();

    return release;
  }, [baseId]);

  // Dialog behaviour: scroll lock, focus, Escape and Tab containment.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    backRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      const next = index < 0 ? 0 : (index + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      e.preventDefault();
      items[next].focus();
    };
    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = prevOverflow;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  const toggleTorch = async () => {
    const scanner = scannerRef.current;
    if (!scanner) return;
    const next = !torchOnRef.current;
    try {
      await scanner.getRunningTrackCameraCapabilities().torchFeature().apply(next);
      torchOnRef.current = next;
      setTorchOn(next);
    } catch {
      setError('Could not switch the flash on this camera.');
    }
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const file = input.files?.[0];
    input.value = ''; // so picking the same file again fires change
    if (!file) return;
    setError(null);
    // Separate instance and mount: works with the camera running or not.
    let fileScanner: Html5Qrcode | null = null;
    try {
      fileScanner = new (await loadQrScanner())(fileMountId, false);
      const text = await fileScanner.scanFile(file, false);
      // The scanner may have been closed while the image was decoding.
      if (rootRef.current) submit(text);
    } catch {
      setError(NO_QR_IN_IMAGE);
    } finally {
      try {
        fileScanner?.clear();
      } catch {
        // Nothing rendered.
      }
    }
  };

  return createPortal(
    <div
      ref={rootRef}
      className="motion-fade fixed inset-0 z-[70] overflow-hidden bg-black text-white"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div ref={cameraHostRef} className="absolute inset-0" />
      <div id={fileMountId} className="hidden" />

      {camera === 'unavailable' ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-950 px-8 text-center">
          <CameraOff className="h-10 w-10 text-white/60" aria-hidden="true" />
          <p className="text-sm font-semibold">{cameraMessage}</p>
          <p className="max-w-xs text-xs text-white/70">
            Upload a photo or screenshot of your ticket QR below, or go back and type the code.
          </p>
        </div>
      ) : (
        <div className="pointer-events-none absolute inset-x-8 top-1/2 mx-auto max-w-sm" aria-hidden="true">
          <div className="tm-scanline" />
          {camera === 'starting' && (
            <p className="mt-4 text-center text-xs font-medium text-white/80">Starting camera…</p>
          )}
        </div>
      )}

      <div className="absolute inset-x-0 top-0 flex items-center gap-2 bg-gradient-to-b from-black/70 to-transparent px-3 pb-10 pt-[calc(0.75rem+env(safe-area-inset-top))]">
        <button
          ref={backRef}
          type="button"
          onClick={onClose}
          className="flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/10"
          aria-label="Back"
        >
          <ArrowLeft className="h-6 w-6" />
        </button>
        <h2 className="text-base font-bold text-white">{title}</h2>
      </div>

      <div className="absolute inset-x-0 bottom-0 flex flex-col items-center gap-4 bg-gradient-to-t from-black/80 to-transparent px-4 pb-[calc(1.5rem+env(safe-area-inset-bottom))] pt-12">
        {error && (
          <div
            role="alert"
            className="flex max-w-sm items-center gap-2 rounded-full bg-white py-1.5 pl-4 pr-1.5 text-xs font-semibold text-slate-900 shadow-lg"
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-slate-100"
              aria-label="Dismiss message"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <div className="flex items-start justify-center gap-10">
          <RoundAction label="Upload" onClick={() => fileInputRef.current?.click()}>
            <ImageIcon className="h-6 w-6" aria-hidden="true" />
          </RoundAction>
          {torchAvailable && (
            <RoundAction
              label={torchOn ? 'Flash On' : 'Flash Off'}
              active={torchOn}
              onClick={() => void toggleTorch()}
            >
              {torchOn ? (
                <Zap className="h-6 w-6" aria-hidden="true" />
              ) : (
                <ZapOff className="h-6 w-6" aria-hidden="true" />
              )}
            </RoundAction>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleFile(e)}
        />
      </div>
    </div>,
    document.body
  );
};

/** Edge-to-edge "scan a QR" screen with image upload and, on phones, a flash toggle. */
export const FullScreenQrScannerModal: React.FC<FullScreenQrScannerModalProps> = ({
  isOpen,
  ...props
}) => (isOpen ? <ScannerScreen {...props} /> : null);
