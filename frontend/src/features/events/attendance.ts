/**
 * Who takes part in an event, and how they got in: mirror of
 * backend/app/events/attendance.py. Pure rules, no storage.
 *
 *   open              any signed-in visitor: their first confirmed purchase or
 *                     claimed receipt creates the pass
 *   ticket_required   only visitors who checked in with a ticket
 *
 * A booth finds a visitor by the event's pass code (EV-XXXXXX) or by the
 * permanent User QR (RP- and 12 hex digits), which is the same at every event.
 */
import type { Event, EventParticipant, TicketUid } from '../../types/types';

const USER_QR = /^RP-[0-9A-F]{12}$/;
const VISITOR_CODE = /EV-[A-Z0-9]{6}|RP-[0-9A-F]{12}/;

/** Events from an API without the setting (before migration 017) are ticket-only. */
export function isOpenEvent(event: Pick<Event, 'check_in_mode'> | null | undefined): boolean {
  return event?.check_in_mode === 'open';
}

export function isUserQr(code: string): boolean {
  return USER_QR.test(code.trim().toUpperCase());
}

/** The pass code or User QR inside whatever a scanner or a cashier entered. */
export function extractVisitorCode(rawScanValue: string): string | null {
  return VISITOR_CODE.exec(rawScanValue.trim().toUpperCase())?.[0] ?? null;
}

/** Demo accounts have no server to draw a random code for them. */
export function demoUserQrCode(userId: string): string {
  return `RP-${userId.replace(/-/g, '').slice(-12).toUpperCase()}`;
}

/**
 * Checked in with a ticket, not only by buying at an open event. The server's
 * answer counts when it sent one; Demo Mode looks at the tickets it holds.
 */
export function isVerifiedAttendee(
  participant: Pick<
    EventParticipant,
    'event_id' | 'user_id' | 'is_verified_attendee' | 'external_ticket_masked' | 'last_verified_at'
  >,
  tickets: readonly Pick<TicketUid, 'event_id' | 'claimed_by_user_id'>[]
): boolean {
  if (typeof participant.is_verified_attendee === 'boolean') return participant.is_verified_attendee;
  if (participant.external_ticket_masked && participant.last_verified_at) return true;
  return tickets.some(
    (t) => t.event_id === participant.event_id && t.claimed_by_user_id === participant.user_id
  );
}
