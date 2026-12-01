// ============================================================================
// DEMO TICKET QUICK-FILL
//
// Quick-fill pills are offered only for real TKT-DEMO-* codes of the selected
// event, and only while they can still be claimed, so a pill never leads to
// an immediate "invalid" or "already claimed" error.
// ============================================================================

import type { TicketUid, UserTypeCode } from '../types/types';

export const DEMO_TICKET_PREFIX = 'TKT-DEMO-';

export type DemoTicketStatus = 'available' | 'claimed' | 'yours';

export interface DemoTicketOption {
  code: string;
  role: UserTypeCode;
  status: DemoTicketStatus;
}

export function isDemoTicketCode(code: string): boolean {
  return code.trim().toUpperCase().startsWith(DEMO_TICKET_PREFIX);
}

export function listDemoTickets(
  tickets: readonly TicketUid[],
  eventId: string | null | undefined,
  currentUserId: string | null | undefined,
  role?: UserTypeCode
): DemoTicketOption[] {
  if (!eventId) return [];
  return tickets
    .filter(
      (t) =>
        t.event_id === eventId &&
        isDemoTicketCode(t.uid_code) &&
        (role === undefined || t.role_type === role)
    )
    .map((t) => ({
      code: t.uid_code.toUpperCase(),
      role: t.role_type,
      status: !t.claimed_by_user_id
        ? ('available' as const)
        : t.claimed_by_user_id === currentUserId
          ? ('yours' as const)
          : ('claimed' as const),
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

/**
 * Whether to render the pills at all: always in Demo Mode, otherwise only
 * when at least one demo code for this event can still be claimed.
 */
export function shouldShowDemoTickets(
  options: readonly DemoTicketOption[],
  isDemoMode: boolean
): boolean {
  if (options.length === 0) return false;
  return isDemoMode || options.some((o) => o.status === 'available');
}
