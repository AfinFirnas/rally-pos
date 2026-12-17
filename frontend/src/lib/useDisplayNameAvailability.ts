import { useEffect, useState } from 'react';
import { apiClient } from '../services/apiClient';
import { DISPLAY_NAME_MIN_LENGTH, displayNameFormatError } from './accountSettings';

/** Phase 14 live "already taken" check on Create Account. */
export const DISPLAY_NAME_CHECK_DEBOUNCE_MS = 350;

export type DisplayNameCheckState =
  | { status: 'idle' }
  | { status: 'checking'; name: string }
  | { status: 'available'; name: string }
  | { status: 'taken'; name: string }
  | { status: 'invalid'; name: string; reason: string }
  | { status: 'error'; name: string };

/** The inline notice under the Display Name field (null = show nothing). */
export function displayNameCheckMessage(state: DisplayNameCheckState): string | null {
  switch (state.status) {
    case 'checking':
      return 'Checking availability...';
    case 'available':
      return 'Display name is available';
    case 'taken':
      return `"${state.name}" is already taken — please choose another name.`;
    case 'invalid':
      return state.reason;
    default:
      return null;
  }
}

/** Submit stays enabled while checking (the server re-checks); never when known bad. */
export function blocksSubmit(state: DisplayNameCheckState): boolean {
  return state.status === 'taken' || state.status === 'invalid';
}

/**
 * Debounced (~350 ms) availability check. Each new keystroke aborts the
 * in-flight request, so a stale answer can never overwrite a newer one. In
 * Demo Mode apiClient answers from the local users.
 */
export function useDisplayNameAvailability(raw: string, enabled: boolean): DisplayNameCheckState {
  const [state, setState] = useState<DisplayNameCheckState>({ status: 'idle' });
  const name = raw.replace(/\s+/g, ' ').trim();

  useEffect(() => {
    // Too short to judge yet: stay quiet instead of nagging on the first letter.
    if (!enabled || name.length < DISPLAY_NAME_MIN_LENGTH) {
      setState({ status: 'idle' });
      return undefined;
    }
    const formatError = displayNameFormatError(name);
    if (formatError) {
      setState({ status: 'invalid', name, reason: formatError });
      return undefined;
    }

    setState({ status: 'checking', name });
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      apiClient
        .checkDisplayNameAvailable(name, { signal: controller.signal })
        .then((res) => {
          if (controller.signal.aborted) return;
          if (res.available) setState({ status: 'available', name });
          else if (res.reason && /taken/i.test(res.reason)) setState({ status: 'taken', name });
          else setState({ status: 'invalid', name, reason: res.reason ?? 'Choose a different name.' });
        })
        .catch(() => {
          // Aborted, rate limited or offline: say nothing; submit re-checks.
          if (!controller.signal.aborted) setState({ status: 'error', name });
        });
    }, DISPLAY_NAME_CHECK_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [name, enabled]);

  return state;
}
