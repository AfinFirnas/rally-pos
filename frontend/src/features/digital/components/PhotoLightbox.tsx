import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, Loader2, X, ZoomIn, ZoomOut } from 'lucide-react';
import type { AlbumPhoto } from '../digitalContracts';
import {
  clampView,
  DOUBLE_TAP_SCALE,
  FIT_VIEW,
  swipeStep,
  tapStep,
  zoomAt,
  type Point,
  type Size,
  type ZoomView,
} from '../lightboxZoom';
import { formatBytes } from '../photoRules';
import { PreviewImage } from './PreviewImage';

interface PhotoLightboxProps {
  photos: readonly AlbumPhoto[];
  index: number;
  title: string;
  downloading: boolean;
  onIndexChange: (index: number) => void;
  onDownload: (photo: AlbumPhoto) => void;
  onClose: () => void;
}

const TAP_PX = 8;
const DOUBLE_TAP_MS = 300;

const barButton =
  'flex h-11 min-w-[44px] items-center justify-center gap-2 rounded-full bg-white/10 px-3 text-sm font-semibold text-white transition hover:bg-white/20 disabled:opacity-40';

/**
 * Full-screen viewer. Arrow keys, swipe or a tap near the edge turn the page;
 * pinch, double-tap, the wheel or the button zoom.
 */
export const PhotoLightbox: React.FC<PhotoLightboxProps> = ({
  photos,
  index,
  title,
  downloading,
  onIndexChange,
  onDownload,
  onClose,
}) => {
  const photo = photos[index];
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState<Size>({ width: 1, height: 1 });
  const [view, setView] = useState<ZoomView>(FIT_VIEW);
  /** Sideways finger movement while not zoomed in. */
  const [dragX, setDragX] = useState(0);
  const [touching, setTouching] = useState(false);
  const [loadedId, setLoadedId] = useState<string | null>(null);

  const go = (step: number) => {
    const next = index + step;
    if (next >= 0 && next < photos.length) onIndexChange(next);
  };
  const zoomTo = (scale: number, point: Point = { x: 0, y: 0 }) =>
    setView((prev) => zoomAt(prev, point, scale, photo, stage));

  useEffect(() => {
    setView(FIT_VIEW);
    setDragX(0);
  }, [photo.id]);

  // Focus moves in on open and back on close; the page behind stays put.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialogRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => setStage({ width: element.clientWidth || 1, height: element.clientHeight || 1 });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The neighbours load ahead, so the next swipe shows its photo at once.
  useEffect(() => {
    for (const neighbour of [photos[index + 1], photos[index - 1]]) {
      if (neighbour) new Image().src = neighbour.preview_url;
    }
  }, [photos, index]);

  const pointFrom = (e: { clientX: number; clientY: number }): Point => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return { x: e.clientX - box.left - box.width / 2, y: e.clientY - box.top - box.height / 2 };
  };

  // React's onWheel cannot stop the page from scrolling, so this listens itself.
  const wheelRef = useRef<(e: WheelEvent) => void>(() => undefined);
  wheelRef.current = (e) => {
    e.preventDefault();
    zoomTo(view.scale * Math.exp(-e.deltaY / 400), pointFrom(e));
  };
  useEffect(() => {
    const element = stageRef.current;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    element?.addEventListener('wheel', onWheel, { passive: false });
    return () => element?.removeEventListener('wheel', onWheel);
  }, []);

  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef({ start: { x: 0, y: 0 }, startedAt: 0, moved: false, pinched: false });
  const lastTap = useRef({ at: 0, x: 0, y: 0 });

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    stageRef.current?.setPointerCapture(e.pointerId);
    const point = pointFrom(e);
    pointers.current.set(e.pointerId, point);
    if (pointers.current.size === 1) {
      gesture.current = { start: point, startedAt: e.timeStamp, moved: false, pinched: false };
      setTouching(true);
    } else {
      gesture.current.pinched = true;
      setDragX(0);
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const previous = pointers.current.get(e.pointerId);
    if (!previous) return;
    const point = pointFrom(e);
    const others = [...pointers.current].filter(([id]) => id !== e.pointerId).map(([, p]) => p);
    pointers.current.set(e.pointerId, point);
    const { start } = gesture.current;
    if (Math.hypot(point.x - start.x, point.y - start.y) > TAP_PX) gesture.current.moved = true;

    if (others.length > 0) {
      const other = others[0];
      const before = Math.hypot(previous.x - other.x, previous.y - other.y);
      const after = Math.hypot(point.x - other.x, point.y - other.y);
      const middle = { x: (point.x + other.x) / 2, y: (point.y + other.y) / 2 };
      if (before > 0) setView((prev) => zoomAt(prev, middle, prev.scale * (after / before), photo, stage));
    } else if (view.scale > 1) {
      setView((prev) =>
        clampView(
          { ...prev, x: prev.x + point.x - previous.x, y: prev.y + point.y - previous.y },
          photo,
          stage
        )
      );
    } else if (!gesture.current.pinched) {
      setDragX(point.x - start.x);
    }
  };

  const onPointerEnd = (e: React.PointerEvent) => {
    if (!pointers.current.delete(e.pointerId) || pointers.current.size > 0) return;
    setTouching(false);
    setDragX(0);
    const { start, startedAt, moved, pinched } = gesture.current;
    if (e.type === 'pointercancel' || pinched) return;
    const point = pointFrom(e);
    if (moved) {
      if (view.scale === 1) go(swipeStep(point.x - start.x, point.y - start.y, e.timeStamp - startedAt));
      return;
    }
    const step = view.scale === 1 ? tapStep(point.x, stage.width) : 0;
    if (step !== 0) {
      go(step);
      return;
    }
    const last = lastTap.current;
    const isDouble =
      e.timeStamp - last.at < DOUBLE_TAP_MS && Math.hypot(point.x - last.x, point.y - last.y) < 40;
    lastTap.current = { at: isDouble ? 0 : e.timeStamp, ...point };
    if (isDouble) zoomTo(view.scale > 1 ? 1 : DOUBLE_TAP_SCALE, point);
  };

  // On the window: a button that disables itself or goes away takes the focus
  // with it, and the keys must still work then.
  const keyRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keyRef.current = (e) => {
    const actions: Record<string, () => void> = {
      Escape: onClose,
      ArrowLeft: () => go(-1),
      ArrowRight: () => go(1),
      Home: () => onIndexChange(0),
      End: () => onIndexChange(photos.length - 1),
      '+': () => zoomTo(view.scale * 1.5),
      '=': () => zoomTo(view.scale * 1.5),
      '-': () => zoomTo(view.scale / 1.5),
    };
    if (e.key === 'Tab') {
      keepFocusInside(e, dialogRef.current);
      return;
    }
    const action = e.ctrlKey || e.metaKey || e.altKey ? undefined : actions[e.key];
    if (!action) return;
    e.preventDefault();
    action();
  };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => keyRef.current(e);
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const zoomed = view.scale > 1;
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`${title}, photo ${index + 1} of ${photos.length}`}
      tabIndex={-1}
      className="motion-fade fixed inset-0 z-[60] flex select-none flex-col bg-black text-white focus:outline-none"
    >
      <div className="flex items-center justify-between gap-3 px-3 pb-2 pt-[calc(0.5rem+env(safe-area-inset-top))]">
        <p aria-live="polite" className="min-w-0 pl-1 text-sm">
          <span className="font-semibold tabular-nums">
            {index + 1} / {photos.length}
          </span>
          <span className="ml-2 hidden text-white/70 sm:inline">{photo.filename}</span>
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={() => zoomTo(zoomed ? 1 : DOUBLE_TAP_SCALE)} className={barButton} aria-label={zoomed ? 'Fit to screen' : 'Zoom in'}>
            {zoomed ? <ZoomOut className="h-5 w-5" /> : <ZoomIn className="h-5 w-5" />}
          </button>
          <button
            type="button"
            onClick={() => onDownload(photo)}
            disabled={downloading}
            className={barButton}
            aria-label={`Download full-size photo, ${formatBytes(photo.size_bytes)}`}
          >
            {downloading ? <Loader2 className="h-5 w-5 animate-spin" /> : <Download className="h-5 w-5" />}
            <span className="tabular-nums">{formatBytes(photo.size_bytes)}</span>
          </button>
          <button type="button" onClick={onClose} className={barButton} aria-label="Close photo">
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div
          ref={stageRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          className={`absolute inset-0 touch-none overflow-hidden ${zoomed ? 'cursor-grab active:cursor-grabbing' : ''}`}
        >
          {loadedId !== photo.id && (
            <Loader2 className="absolute left-1/2 top-1/2 -ml-3 -mt-3 h-6 w-6 animate-spin text-white/60" aria-hidden="true" />
          )}
          <PreviewImage
            key={photo.id}
            photoId={photo.id}
            src={photo.preview_url}
            alt={`${title}, photo ${index + 1}`}
            eager
            onLoad={() => setLoadedId(photo.id)}
            className="relative h-full w-full object-contain"
            style={{
              transform: `translate3d(${view.x + dragX}px, ${view.y}px, 0) scale(${view.scale})`,
              transition: touching ? 'none' : 'transform 180ms ease-out',
            }}
          />
        </div>
        {index > 0 && (
          <button type="button" onClick={() => go(-1)} className={`${barButton} absolute left-3 top-1/2 hidden -translate-y-1/2 sm:flex`} aria-label="Previous photo">
            <ChevronLeft className="h-6 w-6" />
          </button>
        )}
        {index < photos.length - 1 && (
          <button type="button" onClick={() => go(1)} className={`${barButton} absolute right-3 top-1/2 hidden -translate-y-1/2 sm:flex`} aria-label="Next photo">
            <ChevronRight className="h-6 w-6" />
          </button>
        )}
      </div>
      <div className="h-[calc(0.75rem+env(safe-area-inset-bottom))]" />
    </div>,
    document.body
  );
};

function keepFocusInside(e: KeyboardEvent, dialog: HTMLElement | null): void {
  const buttons = Array.from(dialog?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []).filter(
    (button) => button.offsetParent !== null
  );
  if (buttons.length === 0) return;
  const at = buttons.indexOf(document.activeElement as HTMLElement);
  const next = e.shiftKey ? (at <= 0 ? buttons.length - 1 : at - 1) : at === buttons.length - 1 ? 0 : at + 1;
  e.preventDefault();
  buttons[next].focus();
}
