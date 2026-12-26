import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppActions } from '../context/AppContext';
import { publishLiveEvent } from './liveEventBus';
import { EMPTY_REFRESH_PLAN, mergeRefreshPlans, refreshPlanFor, type LiveRefreshPlan } from './liveEvents';
import { useEventLiveStream } from './useEventLiveStream';

/**
 * Keeps one event up to date while its page is open (SSE): bursts of notices
 * become one targeted refresh. Returns a number that goes up when the ranking
 * may have changed.
 */
export function useEventLiveRefresh(eventId: string | undefined, enabled: boolean): number {
  const { refreshEventScope, refreshEventMeetups } = useAppActions();
  const [leaderboardRefreshToken, setLeaderboardRefreshToken] = useState(0);
  const pendingLivePlan = useRef<LiveRefreshPlan>(EMPTY_REFRESH_PLAN);
  const liveFlushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleLiveRefresh = useCallback(
    (plan: LiveRefreshPlan) => {
      pendingLivePlan.current = mergeRefreshPlans(pendingLivePlan.current, plan);
      if (liveFlushTimer.current !== null || !eventId) return;
      liveFlushTimer.current = setTimeout(() => {
        liveFlushTimer.current = null;
        // Nobody is looking: keep the plan and refresh once when the page is back.
        if (document.hidden) return;
        const next = pendingLivePlan.current;
        pendingLivePlan.current = EMPTY_REFRESH_PLAN;
        // The event scope already includes the meetup feed.
        if (next.eventData) {
          void refreshEventScope(eventId).catch(() => undefined);
        } else if (next.meetups) {
          void refreshEventMeetups(eventId).catch(() => undefined);
        }
        if (next.leaderboard) setLeaderboardRefreshToken((n) => n + 1);
      }, 300);
    },
    [eventId, refreshEventScope, refreshEventMeetups]
  );

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden && pendingLivePlan.current !== EMPTY_REFRESH_PLAN) {
        scheduleLiveRefresh(EMPTY_REFRESH_PLAN);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (liveFlushTimer.current !== null) clearTimeout(liveFlushTimer.current);
      liveFlushTimer.current = null;
      pendingLivePlan.current = EMPTY_REFRESH_PLAN;
    };
  }, [scheduleLiveRefresh]);

  useEventLiveStream(eventId, enabled, {
    onEvent: (notice) => {
      // Fan out to in-page listeners (e.g. the POS Claim Receipt modal).
      publishLiveEvent(notice);
      scheduleLiveRefresh(refreshPlanFor(notice.type));
    },
    onResync: () => scheduleLiveRefresh({ eventData: true, meetups: true, leaderboard: true }),
  });

  return leaderboardRefreshToken;
}
