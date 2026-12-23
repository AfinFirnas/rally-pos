import { useCallback, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from './clipboard';

/**
 * "Copied" feedback for copy buttons. `copiedKey` is set only after a copy that
 * actually succeeded; rapid re-clicks restart the timer and unmount clears it.
 */
export function useCopyFeedback(durationMs = 1800): {
  copiedKey: string | null;
  copy: (text: string, key?: string) => Promise<void>;
  reset: () => void;
} {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const mounted = useRef(true);

  const reset = useCallback(() => {
    window.clearTimeout(timer.current);
    setCopiedKey(null);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(timer.current);
    };
  }, []);

  const copy = useCallback(
    async (text: string, key: string = text) => {
      window.clearTimeout(timer.current);
      const ok = await copyToClipboard(text);
      if (!mounted.current) return;
      window.clearTimeout(timer.current);
      setCopiedKey(ok ? key : null);
      if (ok) timer.current = window.setTimeout(() => setCopiedKey(null), durationMs);
    },
    [durationMs]
  );

  return { copiedKey, copy, reset };
}
