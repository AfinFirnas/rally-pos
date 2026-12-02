import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2 } from 'lucide-react';

const TOAST_MS = 2600;

/**
 * One transient confirmation at a time ("Meetup posted", "Meetup closed").
 * Returns `showToast(message)` and the element to render once in the tree.
 * Announced politely to screen readers; it never takes focus.
 */
export function useToast(): { showToast: (message: string) => void; toast: React.ReactNode } {
  // key re-mounts the pill so a repeated message replays its entrance.
  const [current, setCurrent] = useState<{ message: string; key: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const showToast = useCallback((message: string) => {
    window.clearTimeout(timer.current);
    setCurrent({ message, key: Date.now() });
    timer.current = window.setTimeout(() => setCurrent(null), TOAST_MS);
  }, []);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const toast = createPortal(
    <div aria-live="polite" role="status" className="pointer-events-none">
      {current && (
        <div
          key={current.key}
          className="motion-toast fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 z-[70] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-line-strong bg-overlay px-4 py-2 text-xs font-semibold text-ink shadow-lg shadow-black/20"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0 text-money" aria-hidden="true" />
          <span className="truncate">{current.message}</span>
        </div>
      )}
    </div>,
    document.body
  );

  return { showToast, toast };
}
