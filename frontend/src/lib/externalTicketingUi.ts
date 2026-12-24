// Phase 15: organizer UI copy for events whose visitor tickets are verified
// live by an external ticketing provider (KYUUCON 2026, a custom REST API or
// the built-in mock). Such events need no local Visitor codes: only Booths
// (and optional comp passes) use RallyPOS Event Ticket Codes. Pure helpers.
import type { TicketRoleType } from '../types/types';
import type { TicketingProvider } from '../features/events/ticketVerification';

export const EXTERNAL_PROVIDER_NAMES: Record<TicketingProvider, string> = {
  kyuucon_2026: 'KYUUCON 2026 API',
  custom_rest: 'Custom REST API',
  mock: 'Mock Ticketing',
};

export interface ExternalTicketingEventLike {
  ticketing_provider_type?: TicketingProvider | null;
  ticketing_enabled?: boolean;
}

/** Provider name when the event verifies visitor tickets externally, else null. */
export function externalTicketingProviderName(ev: ExternalTicketingEventLike | null | undefined): string | null {
  if (!ev?.ticketing_provider_type || ev.ticketing_enabled === false) return null;
  return EXTERNAL_PROVIDER_NAMES[ev.ticketing_provider_type] ?? null;
}

/** The ticket part of an event card's metadata line. */
export function eventTicketSummary(
  providerName: string | null,
  ticketCount: number,
  boothCodeCount: number
): string {
  if (!providerName) return `${ticketCount} ${ticketCount === 1 ? 'ticket' : 'tickets'}`;
  const base = `External tickets (${providerName})`;
  if (boothCodeCount <= 0) return base;
  return `${base} · ${boothCodeCount} booth ${boothCodeCount === 1 ? 'code' : 'codes'}`;
}

export type EventTicketCta =
  | { kind: 'none' }
  | { kind: 'external'; message: string; buttonLabel: string }
  | { kind: 'local'; message: string; buttonLabel: string };

/**
 * The strip under an event card. External events only prompt for Booth codes
 * and the prompt disappears once one exists; local-only events keep the
 * original "generate ticket codes" call to action.
 */
export function eventTicketCta(input: {
  archived: boolean;
  providerName: string | null;
  ticketCount: number;
  boothCodeCount: number;
  justCreated: boolean;
  /** Open entry: only booths need a code. */
  openEntry?: boolean;
}): EventTicketCta {
  if (input.archived) return { kind: 'none' };
  if (input.providerName) {
    if (input.boothCodeCount > 0) return { kind: 'none' };
    return {
      kind: 'external',
      message: `Visitor tickets are verified live via ${input.providerName}. Generate local codes only for Booths (or comp passes).`,
      buttonLabel: 'Generate Booth Codes',
    };
  }
  if (!input.justCreated && input.ticketCount > 0) return { kind: 'none' };
  if (input.openEntry && input.ticketCount === 0) {
    return {
      kind: 'local',
      message: 'No Event Ticket Codes yet. Booths need one to join; visitors do not.',
      buttonLabel: 'Generate Ticket Codes',
    };
  }
  return {
    kind: 'local',
    message:
      input.ticketCount === 0
        ? 'No Event Ticket Codes yet. Visitors and booths need one to check in.'
        : 'Ready for check-in? Generate more Event Ticket Codes.',
    buttonLabel: 'Generate Ticket Codes',
  };
}

/** Banner at the top of the Ticket Codes tab for an external-ticketing event. */
export function ticketCodesExternalBanner(providerName: string): string {
  return `Visitor tickets for this event are verified externally via ${providerName}. Local codes are only needed for Booths; Visitor codes here act as comp passes.`;
}

/** Default role in the code generator: Booth for external events. */
export function defaultTicketRole(providerName: string | null): TicketRoleType {
  return providerName ? 'merchant' : 'buyer';
}
