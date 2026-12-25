import { useSyncExternalStore } from 'react';
import type { OfflineQueueStatusSnapshot } from '../../types/types';
import { offlineQueue } from './offlineQueue';

const subscribe = (onChange: () => void) => offlineQueue.subscribe(onChange);
const getSnapshot = () => offlineQueue.getSnapshot();

/**
 * State of the offline sales queue. Read here and not from useApp(), so a sync
 * check re-renders the status badge at most, never the page around it.
 */
export function useOfflineStatus(): OfflineQueueStatusSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
