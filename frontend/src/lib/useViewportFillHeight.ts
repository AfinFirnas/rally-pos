import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * Phase 14: height (px) that makes `ref` fill the viewport from where it starts
 * on the page down to the bottom edge, minus `bottomReservePx` (e.g. a fixed
 * mobile tab bar) and anything still laid out below it, so the outer page has
 * nothing left to scroll. Inner feeds then scroll on their own, chat-style.
 *
 * Recomputed on resize / orientation change and whenever the page above it
 * changes height (an install banner appearing, the sub-nav wrapping). Returns
 * null until measured (and on the server).
 */
export function useViewportFillHeight(
  ref: RefObject<HTMLElement>,
  { bottomReservePx = 0, minPx = 360 }: { bottomReservePx?: number; minPx?: number } = {}
): number | null {
  const [height, setHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let frame = 0;

    const measure = () => {
      const el = ref.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const top = rect.top + window.scrollY;
      // Space the page still takes below this element (its padding etc.).
      const below = Math.max(
        0,
        document.documentElement.scrollHeight - (top + rect.height) - bottomReservePx
      );
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const next = Math.max(minPx, Math.floor(viewport - top - bottomReservePx - below));
      setHeight((prev) => (prev === next ? prev : next));
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    measure();
    window.addEventListener('resize', schedule);
    window.addEventListener('orientationchange', schedule);
    window.visualViewport?.addEventListener('resize', schedule);
    // Anything above us changing size moves our top edge.
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    const parent = ref.current?.parentElement;
    if (observer) {
      observer.observe(document.body);
      if (parent) observer.observe(parent);
    }

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('orientationchange', schedule);
      window.visualViewport?.removeEventListener('resize', schedule);
      observer?.disconnect();
    };
  }, [ref, bottomReservePx, minPx]);

  return height;
}
