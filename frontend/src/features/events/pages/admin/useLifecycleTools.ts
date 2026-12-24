import React, { useState } from 'react';
import { useApp } from '../../../../context/AppContext';
import { soundFeedback } from '../../../../lib/soundFeedback';
import {
  buildCreateEventTicketingInput,
  EMPTY_CREATE_EVENT_TICKETING,
  TICKETING_BADGE_LABELS,
  type CreateEventTicketingDraft,
} from '../../../../lib/createEventTicketing';
import { randomVoidPin } from '../../../../lib/voidPin';
import { DEFAULT_MEETUP_LOCATIONS } from '../../../../types/types';
import type { ClientDataset, Event } from '../../../../types/types';
import { parseIdrInput } from '../../../sales/ledgerEngine';
import { organizerApi } from '../../organizerApi';
import { parseScoringDraft, scoringDraftFor, type EventScoringInput, type ScoringDraft } from '../../scoringDraft';
import type { TicketingConfigInput } from '../../ticketVerification';
import type { AdminFeedback } from './adminFeedback';

/**
 * Multi-Event Lifecycle tab state: the Create Event form, per-event meetup
 * location editor, void PIN reveal and Start / Archive. Lives in the page so
 * a half-typed form survives switching tabs.
 */
export function useLifecycleTools({
  feedback,
  onEventCreated,
}: {
  feedback: AdminFeedback;
  onEventCreated: (eventId: string) => void;
}) {
  const { currentUser, updateDataset, createEvent: createEventAction, updateEventMeetupLocations, updateEventScoring } = useApp();
  const setErrorMsg = feedback.error;
  const showToast = feedback.toast;
  const updateLiveDataset = (updater: (prev: ClientDataset) => ClientDataset) => {
    updateDataset(updater);
  };

  const [newEventName, setNewEventName] = useState('');
  const [newEventDesc, setNewEventDesc] = useState('');
  const [newEventMinSpend, setNewEventMinSpend] = useState('20000');
  const [newEventScoring, setNewEventScoring] = useState<ScoringDraft>(() => scoringDraftFor());
  const [newEventPin, setNewEventPin] = useState(randomVoidPin);
  const [newEventStartDate, setNewEventStartDate] = useState('');
  const [newEventEndDate, setNewEventEndDate] = useState('');
  const [newEventTime, setNewEventTime] = useState('');
  const [newEventVenue, setNewEventVenue] = useState('');
  // Phase 15: optional 3rd-party ticketing API, saved with the new event.
  const [newEventTicketing, setNewEventTicketing] = useState<CreateEventTicketingDraft>(EMPTY_CREATE_EVENT_TICKETING);
  const [newMeetupLocations, setNewMeetupLocations] = useState<string[]>([
    ...DEFAULT_MEETUP_LOCATIONS,
  ]);
  const [newMeetupLocationInput, setNewMeetupLocationInput] = useState('');
  const [meetupLocationsDraft, setMeetupLocationsDraft] = useState<string[]>([
    ...DEFAULT_MEETUP_LOCATIONS,
  ]);
  const [meetupLocationInput, setMeetupLocationInput] = useState('');
  const [savingMeetupLocations, setSavingMeetupLocations] = useState(false);
  const [creatingEvent, setCreatingEvent] = useState(false);
  // Existing-event meetup locations are edited inside that event's card only.
  const [editingMeetupEventId, setEditingMeetupEventId] = useState<string | null>(null);
  // Leaderboard scoring of an existing event, edited inside its card.
  const [scoringEdit, setScoringEdit] = useState<{ eventId: string; draft: ScoringDraft } | null>(null);
  const [savingScoring, setSavingScoring] = useState(false);
  const [revealedPinEventIds, setRevealedPinEventIds] = useState<Set<string>>(() => new Set());
  // Event that was just created/started: its card offers "Generate ticket codes".
  const [ticketCtaEventId, setTicketCtaEventId] = useState<string | null>(null);

  const togglePinReveal = (eventId: string) => {
    setRevealedPinEventIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  };

  const openMeetupEditor = (ev: Event) => {
    if (editingMeetupEventId === ev.id) {
      setEditingMeetupEventId(null);
      return;
    }
    setEditingMeetupEventId(ev.id);
    setMeetupLocationsDraft([...ev.meetup_locations]);
    setMeetupLocationInput('');
  };

  const handleCreateEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newEventName.trim();
    const cleanPin = newEventPin.trim();
    const minSpend = Math.max(0, parseIdrInput(newEventMinSpend));

    if (cleanName.length < 3) {
      setErrorMsg('Event name must be at least 3 characters.');
      return;
    }
    if (cleanPin.length < 4) {
      setErrorMsg('Global Void Admin PIN must be at least 4 characters.');
      return;
    }
    if (newEventEndDate && !newEventStartDate) {
      setErrorMsg('Add a start date before the end date.');
      return;
    }
    if (newEventStartDate && newEventEndDate && newEventEndDate < newEventStartDate) {
      setErrorMsg('End date cannot be before the start date.');
      return;
    }
    let scoring: EventScoringInput;
    try {
      scoring = parseScoringDraft(newEventScoring);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Check the scoring fields.');
      return;
    }
    let ticketingInput: TicketingConfigInput | null;
    try {
      ticketingInput = buildCreateEventTicketingInput(newEventTicketing);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Check the ticketing API fields.');
      return;
    }

    setCreatingEvent(true);
    setErrorMsg(null);
    try {
      const newEvent = await createEventAction({
        name: cleanName,
        description:
          newEventDesc.trim() || 'Live Dual-IDR POS & Stamp Rally event.',
        min_stamp_spend_idr: minSpend,
        scoring,
        admin_void_pin: cleanPin,
        meetup_locations: newMeetupLocations,
        start_date: newEventStartDate || undefined,
        end_date: newEventEndDate || undefined,
        event_time: newEventTime.trim() || undefined,
        venue_location: newEventVenue.trim() || undefined,
        ticketing_verification: ticketingInput,
      });
      onEventCreated(newEvent.id);
      setTicketCtaEventId(newEvent.id);
      setNewEventName('');
      setNewEventPin(randomVoidPin());
      setNewEventDesc('');
      setNewEventStartDate('');
      setNewEventEndDate('');
      setNewEventTime('');
      setNewEventVenue('');
      setNewEventScoring(scoringDraftFor());
      setNewMeetupLocations([...DEFAULT_MEETUP_LOCATIONS]);
      setNewMeetupLocationInput('');
      setNewEventTicketing(EMPTY_CREATE_EVENT_TICKETING);
      await soundFeedback.playSuccessChime(false);
      showToast(
        newEvent.ticketing_provider_type
          ? `Created draft event "${newEvent.name}" with ${TICKETING_BADGE_LABELS[newEvent.ticketing_provider_type]} ticket verification. Edit it anytime in Ticket Verification.`
          : `Created draft event "${newEvent.name}". Generate its ticket codes, then Start Event to go live.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create event.');
    } finally {
      setCreatingEvent(false);
    }
  };

  const addNewMeetupLocation = () => {
    const location = newMeetupLocationInput.trim();
    if (!location) return;
    setNewMeetupLocations((locations) =>
      locations.some((item) => item.toLowerCase() === location.toLowerCase())
        ? locations
        : [...locations, location]
    );
    setNewMeetupLocationInput('');
  };

  const addMeetupLocation = () => {
    const location = meetupLocationInput.trim();
    if (!location) return;
    setMeetupLocationsDraft((locations) =>
      locations.some((item) => item.toLowerCase() === location.toLowerCase())
        ? locations
        : [...locations, location]
    );
    setMeetupLocationInput('');
  };

  const handleSaveMeetupLocations = async () => {
    if (!editingMeetupEventId) return;
    setSavingMeetupLocations(true);
    setErrorMsg(null);
    try {
      const updatedEvent = await updateEventMeetupLocations(
        editingMeetupEventId,
        meetupLocationsDraft
      );
      setMeetupLocationsDraft(updatedEvent.meetup_locations);
      setEditingMeetupEventId(null);
      showToast(`Meetup locations saved for ${updatedEvent.name}.`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to save meetup locations.'
      );
    } finally {
      setSavingMeetupLocations(false);
    }
  };

  const toggleScoringEditor = (ev: Event) => {
    setScoringEdit((prev) =>
      prev?.eventId === ev.id ? null : { eventId: ev.id, draft: scoringDraftFor(ev) }
    );
  };

  const handleSaveScoring = async () => {
    if (!scoringEdit) return;
    setSavingScoring(true);
    setErrorMsg(null);
    try {
      const updatedEvent = await updateEventScoring(
        scoringEdit.eventId,
        parseScoringDraft(scoringEdit.draft)
      );
      setScoringEdit(null);
      showToast(`Scoring saved for ${updatedEvent.name}. The leaderboard was recalculated.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to save scoring.');
    } finally {
      setSavingScoring(false);
    }
  };

  const handleSetEventStatus = async (ev: Event, nextStatus: 'active' | 'archived') => {
    try {
      const { event: updatedEvent, welcome_announcement } =
        await organizerApi.updateEventStatus(
          ev.id,
          nextStatus,
          currentUser ?? undefined
        );

      updateLiveDataset((prev) => ({
        ...prev,
        events: prev.events.map((item) =>
          item.id === updatedEvent.id ? updatedEvent : item
        ),
        event_chat_messages: welcome_announcement
          ? [welcome_announcement, ...prev.event_chat_messages]
          : prev.event_chat_messages,
      }));

      await soundFeedback.playTapTick();
      if (nextStatus === 'active') setTicketCtaEventId(updatedEvent.id);
      showToast(
        nextStatus === 'active'
          ? `${ev.name} is now LIVE! Event Hub, POS & Group Chat activated.`
          : `${ev.name} has been archived and final standings locked.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update event status.');
    }
  };

  return {
    newEventName, setNewEventName, newEventDesc, setNewEventDesc,
    newEventMinSpend, setNewEventMinSpend, newEventPin, setNewEventPin,
    newEventScoring, setNewEventScoring, scoringEdit, setScoringEdit, savingScoring,
    toggleScoringEditor, handleSaveScoring,
    newEventStartDate, setNewEventStartDate, newEventEndDate, setNewEventEndDate,
    newEventTime, setNewEventTime, newEventVenue, setNewEventVenue,
    newEventTicketing, setNewEventTicketing,
    newMeetupLocations, setNewMeetupLocations, newMeetupLocationInput, setNewMeetupLocationInput,
    meetupLocationsDraft, setMeetupLocationsDraft, meetupLocationInput, setMeetupLocationInput,
    savingMeetupLocations, creatingEvent, editingMeetupEventId, setEditingMeetupEventId,
    revealedPinEventIds, ticketCtaEventId, setTicketCtaEventId,
    togglePinReveal, openMeetupEditor, handleCreateEvent, addNewMeetupLocation, addMeetupLocation,
    handleSaveMeetupLocations, handleSetEventStatus,
  };
}

export type LifecycleTools = ReturnType<typeof useLifecycleTools>;
