import { publishLiveEvent } from '../../lib/liveEventBus';
import type { LiveEvent } from '../../lib/liveEvents';
import { createUuid } from './localStore';

/** Demo Mode live notice: this tab + the other tabs of this browser. */
export function publishDemoLiveEvent(type: LiveEvent['type'], eventId: string, data: Partial<LiveEvent>): void {
  publishLiveEvent(
    { id: createUuid(), type, event_id: eventId, at: new Date().toISOString(), ...data },
    { crossTab: true }
  );
}
