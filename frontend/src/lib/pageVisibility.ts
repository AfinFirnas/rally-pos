// Timers that rest while nobody sees the page: a hidden tab (document.hidden)
// polls nothing and re-renders nothing, and catches up when it comes back.

export interface VisibilitySource {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

const pageSource = (): VisibilitySource | null => (typeof document === 'undefined' ? null : document);

/**
 * setInterval that stops while the page is hidden. On return it runs once
 * straight away, then continues. Returns the stop function.
 */
export function startVisibleInterval(
  run: () => void,
  intervalMs: number,
  source: VisibilitySource | null = pageSource()
): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const start = () => {
    if (timer === null) timer = setInterval(run, intervalMs);
  };
  const onChange = () => {
    if (source?.hidden) {
      stop();
    } else if (timer === null) {
      run();
      start();
    }
  };
  if (!source?.hidden) start();
  source?.addEventListener('visibilitychange', onChange);
  return () => {
    stop();
    source?.removeEventListener('visibilitychange', onChange);
  };
}
