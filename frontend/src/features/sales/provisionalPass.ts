import { createUuid } from '../../services/api/localStore';
import type { EventParticipant } from '../../types/types';

/**
 * Stands in for a pass this device does not have: an offline scan, or a User QR
 * whose owner joins the open event with this very sale. The checkout sends the
 * code, and the server answers with the real pass.
 */
export function provisionalPass(eventId: string, code: string, userId: string = createUuid()): EventParticipant {
  const now = new Date().toISOString();
  return {
    id: createUuid(),
    event_id: eventId,
    user_id: userId,
    qr_code: code,
    actual_spent_idr: 0,
    leaderboard_idr: 0,
    streak_expires_at: null,
    created_at: now,
    updated_at: now,
  };
}
