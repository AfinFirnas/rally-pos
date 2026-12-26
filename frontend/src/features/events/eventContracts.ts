/**
 * Request / response shapes and shared error copy of the Event & Organizer
 * API. The wording of every message matches the backend exactly (see
 * backend/app/events), so Demo Mode and the live API read the same.
 */
import type { EventScheduleInput } from './eventSchedule';
import type { TicketingConfigInput, TicketVerification } from './ticketVerification';
import type {
  CheckInMode,
  Event,
  EventChatMessage,
  EventParticipant,
  Stamp,
  Tenant,
  TenantEvent,
  TenantItem,
  TicketRoleType,
  TicketUid,
  Transaction,
  User,
  UserTypeCode,
} from '../../types/types';

export interface EventsBootstrapResponse {
  events: Event[];
  participants: EventParticipant[];
  tenants: Tenant[];
  tenant_events: TenantEvent[];
  tenant_items: TenantItem[];
  stamps: Stamp[];
  transactions: Transaction[];
  ticket_uids: TicketUid[];
  meetups: EventChatMessage[];
  users: User[];
}

/**
 * Merchant tickets register this event's booth for the caller's global brand.
 * Returning merchants reuse their brand + menu; brand_name / brand_description
 * only create a brand when they have none. tenant_id picks one of several brands.
 */
export interface CheckInRequest {
  uid_code: string;
  booth_number?: string;
  tenant_id?: string;
  brand_name?: string;
  brand_description?: string;
}

export interface CheckInResponse {
  event: Event;
  role_type: UserTypeCode;
  participant: EventParticipant;
  tenant: Tenant | null;
  tenant_event: TenantEvent | null;
  is_new_brand: boolean;
  check_in_stamp: Stamp;
  ticket_uid?: TicketUid;
  user?: User;
  is_new_join: boolean;
  /** Phase 12: set when the visitor checked in with an external ticket code. */
  ticket_verification?: TicketVerification | null;
}

export type LinkBoothRequest = CheckInRequest;

export interface LinkBoothResponse {
  user: User;
  tenant: Tenant;
  tenant_event: TenantEvent;
  is_new_brand: boolean;
  participant: EventParticipant;
  check_in_stamp: Stamp;
  ticket_uid?: TicketUid;
}

/** One registered booth on the Floor Traffic Radar, with its confirmed sales. */
export interface FloorTrafficBooth {
  tenant_event_id: string;
  tenant_id: string;
  booth_number: string;
  brand_name: string;
  /** Run by an organizer: shown, but never a bounty target. */
  is_organizer_booth: boolean;
  order_count: number;
  unique_buyers: number;
  total_revenue_idr: number;
  last_sale_at: string | null;
}

/** GET /api/organizer/events/{id}/floor-traffic, coldest booth first. */
export interface FloorTrafficResponse {
  event_id: string;
  booths: FloorTrafficBooth[];
}

/** GET /api/events/{id}/participants/search: the visitors a cashier may mean. */
export interface VisitorSearchHit {
  participant: EventParticipant;
  username: string;
}

/** GET /api/events/{id}/participants/lookup: POS scan of a pass or a User QR. */
export interface ParticipantLookupResponse {
  /** null for a User QR whose owner has not joined this open event yet. */
  participant: EventParticipant | null;
  username: string;
  /** The sale itself creates the pass. Missing on APIs before migration 017. */
  joins_on_sale?: boolean;
  /** null when the event does not verify tickets, or lets everybody in. */
  ticket_verification: TicketVerification | null;
}

export type CreateEventRequest = {
  name: string;
  description: string;
  min_stamp_spend_idr: number;
  admin_void_pin: string;
  cold_bounty_multiplier?: number;
  hidden_bounty_bonus_idr?: number;
  venue_zones?: string[];
  meetup_locations?: string[];
  /** Omitted: open. */
  check_in_mode?: CheckInMode;
  /** Phase 15: optional 3rd-party ticketing API, saved with the event. */
  ticketing_verification?: TicketingConfigInput | null;
} & EventScheduleInput;

export type CreateEventTicketsRequest =
  | { mode: 'generate'; role_type: TicketRoleType; count: number }
  | { mode: 'import'; tickets: Array<{ uid_code: string; role_type: TicketRoleType }> };

export interface EventStatusResponse {
  event: Event;
  welcome_announcement: EventChatMessage | null;
}

export interface ColdBountyRequest {
  tenant_event_ids: string[];
  multiplier: number;
  duration_minutes?: number;
}

export interface ColdBountyResponse {
  tenant_events: TenantEvent[];
  announcement: EventChatMessage | null;
}

// ---------------------------------------------------------------------------
// Shared error copy
// ---------------------------------------------------------------------------
export const EVENT_NOT_FOUND_MESSAGE = 'Event not found.';
export const SELECTED_EVENT_NOT_FOUND_MESSAGE = 'Selected event was not found.';
export const BOOTH_NOT_FOUND_MESSAGE = 'Booth not found.';
export const BOOTH_NOT_PROVISIONED_MESSAGE = 'Tenant booth could not be provisioned for this ticket.';

export function visitorQrNotRegisteredMessage(normalizedQr: string): string {
  return `Visitor QR "${normalizedQr}" is not registered in this event.`;
}

export function ticketNeededMessage(eventName: string): string {
  return (
    `This visitor has not checked in to ${eventName} yet. ` +
    'The event needs a ticket: ask them to check in first, or sell as Walk-Up.'
  );
}

export function boothNumberTakenMessage(boothNumber: string): string {
  return `Booth number "${boothNumber}" is already taken at this event. Choose a different booth number.`;
}

export function alreadyHasBoothMessage(boothNumber: string, eventName: string): string {
  return `You already have booth ${boothNumber} at ${eventName}. Open the Event Hub to manage it.`;
}
