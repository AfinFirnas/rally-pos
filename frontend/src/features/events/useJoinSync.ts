import { useCallback } from 'react';
import { useAppActions, useSession } from '../../context/AppContext';

/**
 * Stores the outcome of a sale or a claim. When it also created the visitor's
 * pass, the response leaves out the check-in stamp and event count that came
 * with it: Demo Mode then re-reads its store, live mode refetches the event.
 */
export function useJoinSync() {
  const { isDemoMode } = useSession();
  const { refreshEventScope } = useAppActions();
  return useCallback(
    (eventId: string, joined: boolean, apply: () => void) => {
      if (!joined || !isDemoMode) apply();
      if (joined) void refreshEventScope(eventId).catch(() => undefined);
    },
    [isDemoMode, refreshEventScope]
  );
}
