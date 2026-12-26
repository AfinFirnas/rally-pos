/**
 * The Edit Event form: what it starts with, what it may save and what changed.
 * Same limits and messages as the server (backend app/schema_modules/events.py,
 * UpdateEventRequest). Only changed fields are sent.
 */
import type { CheckInMode, Event } from '../../types/types';
import { isOpenEvent } from './attendance';
import { normalizeEventSchedule } from './eventSchedule';

export const EVENT_NAME_MIN_LENGTH = 2;
export const EVENT_NAME_MAX_LENGTH = 120;
export const EVENT_DESCRIPTION_MAX_LENGTH = 5000;
export const VOID_PIN_MAX_DIGITS = 6;
const MAX_MIN_SPEND_IDR = 1_000_000_000;
const NEW_VOID_PIN = /^[0-9]{4,6}$/;

export const VOID_PIN_FORMAT_MESSAGE = 'Void PIN must be 4 to 6 digits.';

export type EventChanges = Partial<
  Pick<
    Event,
    | 'name'
    | 'description'
    | 'start_date'
    | 'end_date'
    | 'event_time'
    | 'venue_location'
    | 'min_stamp_spend_idr'
    | 'check_in_mode'
    | 'admin_void_pin'
    | 'meetup_locations'
  >
>;

export interface EventDraft {
  name: string;
  description: string;
  startDate: string;
  endDate: string;
  eventTime: string;
  venue: string;
  minSpendIdr: number | null;
  checkInMode: CheckInMode;
  /** Blank keeps the current PIN. */
  newVoidPin: string;
}

export function eventDraft(event: Event): EventDraft {
  return {
    name: event.name,
    description: event.description,
    startDate: event.start_date ?? '',
    endDate: event.end_date ?? '',
    eventTime: event.event_time ?? '',
    venue: event.venue_location ?? '',
    minSpendIdr: event.min_stamp_spend_idr,
    checkInMode: isOpenEvent(event) ? 'open' : 'ticket_required',
    newVoidPin: '',
  };
}

/** Throws a user-facing Error for a value the server would refuse. */
export function checkEventChanges(changes: EventChanges): void {
  const { name, description, min_stamp_spend_idr: minSpend, admin_void_pin: pin } = changes;
  if (name !== undefined && (name.length < EVENT_NAME_MIN_LENGTH || name.length > EVENT_NAME_MAX_LENGTH)) {
    throw new Error(`Event title must be ${EVENT_NAME_MIN_LENGTH} to ${EVENT_NAME_MAX_LENGTH} characters.`);
  }
  if (description !== undefined && description.length > EVENT_DESCRIPTION_MAX_LENGTH) {
    throw new Error(`Description must be at most ${EVENT_DESCRIPTION_MAX_LENGTH} characters.`);
  }
  if (minSpend !== undefined && (!Number.isInteger(minSpend) || minSpend < 0 || minSpend > MAX_MIN_SPEND_IDR)) {
    throw new Error('Min spend must be a whole Rupiah amount of 0 or more.');
  }
  if (pin !== undefined && !NEW_VOID_PIN.test(pin)) throw new Error(VOID_PIN_FORMAT_MESSAGE);
}

/** The fields the organizer changed, cleaned and checked. Empty when nothing did. */
export function eventChanges(event: Event, draft: EventDraft): EventChanges {
  if (draft.minSpendIdr === null) throw new Error('Enter a min spend. Use 0 to stamp every purchase.');
  const next: EventChanges = {
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...normalizeEventSchedule({
      start_date: draft.startDate,
      end_date: draft.endDate,
      event_time: draft.eventTime,
      venue_location: draft.venue,
    }),
    min_stamp_spend_idr: draft.minSpendIdr,
    check_in_mode: draft.checkInMode,
  };
  const stored = eventDraft(event);
  const current: EventChanges = {
    name: event.name,
    description: event.description,
    start_date: event.start_date ?? null,
    end_date: event.end_date ?? null,
    event_time: event.event_time ?? null,
    venue_location: event.venue_location ?? null,
    min_stamp_spend_idr: event.min_stamp_spend_idr,
    check_in_mode: stored.checkInMode,
  };
  const changes: EventChanges = Object.fromEntries(
    Object.entries(next).filter(([field, value]) => value !== current[field as keyof EventChanges])
  );
  // The two dates are one range: the server checks them together.
  if ('start_date' in changes || 'end_date' in changes) {
    changes.start_date = next.start_date;
    changes.end_date = next.end_date;
  }
  const pin = draft.newVoidPin.trim();
  if (pin) {
    if (pin === event.admin_void_pin) throw new Error('That is already the Void PIN. Choose a different one.');
    changes.admin_void_pin = pin;
  }
  checkEventChanges(changes);
  return changes;
}

/** Whether voids at this event have a PIN to ask for. */
export function hasVoidPin(event: Pick<Event, 'admin_void_pin' | 'has_void_pin'>): boolean {
  return event.has_void_pin ?? Boolean(event.admin_void_pin);
}
