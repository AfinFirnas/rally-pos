import { lazy, useState, type ComponentType } from 'react';

/** The code of a view could not be downloaded (offline, or a newer version was deployed). */
export class ViewLoadError extends Error {
  constructor(readonly reason: unknown) {
    super('This part of the app could not be downloaded.');
    this.name = 'ViewLoadError';
  }
}

export interface LazyView<P> {
  (props: P): JSX.Element;
  /** Downloads the code ahead of time. Rejects like the view itself would. */
  preload: () => Promise<unknown>;
}

/**
 * React.lazy for a named export, plus `preload()`. A view that is already
 * downloaded renders at once: React.lazy alone always shows the Suspense
 * fallback first, even for code that is already here.
 */
export function lazyView<P extends object>(load: () => Promise<ComponentType<P>>): LazyView<P> {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<{ default: ComponentType<P> }> | null = null;

  const fetchOnce = () => {
    pending ??= load().then(
      (component) => {
        loaded = component;
        return { default: component };
      },
      (err: unknown) => {
        // React.lazy remembers a failure for good; the next mount tries again.
        pending = null;
        Pending = lazy(fetchOnce) as unknown as ComponentType<P>;
        throw new ViewLoadError(err);
      }
    );
    return pending;
  };
  let Pending = lazy(fetchOnce) as unknown as ComponentType<P>;

  // Picked once per mount: swapping it later would remount the view.
  const View = (props: P) => {
    const [Component] = useState<ComponentType<P>>(() => loaded ?? Pending);
    return <Component {...props} />;
  };
  return Object.assign(View, { preload: fetchOnce });
}

type IdleScheduler = (run: () => void) => void;

const whenIdle: IdleScheduler = (run) => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 4000 });
  else setTimeout(run, 1500);
};

/**
 * Downloads views the visitor is likely to open next, one at a time while the
 * browser is idle, so that opening them is instant and works offline. A failed
 * download is ignored here: opening the view tries again and reports it.
 */
export function preloadWhenIdle(
  loads: ReadonlyArray<() => Promise<unknown>>,
  schedule: IdleScheduler = whenIdle
): () => void {
  let cancelled = false;
  const next = (index: number) => {
    if (cancelled || index >= loads.length) return;
    schedule(() => {
      if (cancelled) return;
      const proceed = () => next(index + 1);
      loads[index]().then(proceed, proceed);
    });
  };
  next(0);
  return () => {
    cancelled = true;
  };
}
