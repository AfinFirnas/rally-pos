import React, { useMemo } from 'react';
import { Archive, ArrowRight, ChevronDown, DoorOpen, Eye, EyeOff, Info, KeyRound, MapPin, Play, Plus, ShieldCheck, Ticket, Trophy, X } from 'lucide-react';
import { useApp } from '../../../../context/AppContext';
import { EventScheduleMeta } from '../../../../components/EventScheduleMeta';
import { isOpenEvent } from '../../attendance';
import { CHECK_IN_MODE_LABELS, CheckInModeField } from '../../components/CheckInModeField';
import { CreateEventTicketingSection } from '../../components/CreateEventTicketingSection';
import { ScoringFields } from '../../components/ScoringFields';
import { TICKETING_BADGE_LABELS } from '../../../../lib/createEventTicketing';
import { eventTicketCta, eventTicketSummary, externalTicketingProviderName } from '../../../../lib/externalTicketingUi';
import { formatIdr, parseIdrInput } from '../../../sales/ledgerEngine';
import type { LifecycleTools } from './useLifecycleTools';

/** Multi-Event Lifecycle: create draft events and start / archive every event. */
export const LifecycleTab: React.FC<{
  lifecycle: LifecycleTools;
  onOpenTicketing: (eventId: string) => void;
  goToTicketGenerator: (eventId: string) => void;
}> = ({ lifecycle, onOpenTicketing, goToTicketGenerator }) => {
  const { dataset: liveDataset } = useApp();
  const {
    newEventName, setNewEventName, newEventDesc, setNewEventDesc,
    newEventMinSpend, setNewEventMinSpend, newEventPin, setNewEventPin,
    newEventScoring, setNewEventScoring, scoringEdit, setScoringEdit, savingScoring,
    toggleScoringEditor, handleSaveScoring,
    newEventStartDate, setNewEventStartDate, newEventEndDate, setNewEventEndDate,
    newEventTime, setNewEventTime, newEventVenue, setNewEventVenue,
    newEventTicketing, setNewEventTicketing,
    newEventCheckInMode, setNewEventCheckInMode, editingCheckInEventId, savingCheckInMode,
    toggleCheckInEditor, handleSetCheckInMode,
    newMeetupLocations, setNewMeetupLocations, newMeetupLocationInput, setNewMeetupLocationInput,
    meetupLocationsDraft, setMeetupLocationsDraft, meetupLocationInput, setMeetupLocationInput,
    savingMeetupLocations, creatingEvent, editingMeetupEventId, setEditingMeetupEventId,
    revealedPinEventIds, ticketCtaEventId,
    togglePinReveal, openMeetupEditor, handleCreateEvent, addNewMeetupLocation, addMeetupLocation,
    handleSaveMeetupLocations, handleSetEventStatus,
  } = lifecycle;

  const ticketCountByEvent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of liveDataset.ticket_uids) {
      counts.set(t.event_id, (counts.get(t.event_id) ?? 0) + 1);
    }
    return counts;
  }, [liveDataset.ticket_uids]);

  const boothCodeCountByEvent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of liveDataset.ticket_uids) {
      if (t.role_type !== 'merchant') continue;
      counts.set(t.event_id, (counts.get(t.event_id) ?? 0) + 1);
    }
    return counts;
  }, [liveDataset.ticket_uids]);

  return (
    <div className="grid gap-6 lg:grid-cols-12">
      <form
        onSubmit={handleCreateEvent}
        className="space-y-4 rounded-2xl border border-line bg-surface/95 p-6 lg:col-span-5"
      >
        <h2 className="flex items-center gap-2 text-lg font-bold text-ink">
          <Plus className="h-5 w-5 text-success-400" />
          Create New Event
        </h2>
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
            Event Name
          </label>
          <input
            type="text"
            required
            value={newEventName}
            onChange={(e) => setNewEventName(e.target.value)}
            placeholder="e.g. Comifuro 21"
            className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft">
            Description
          </label>
          <textarea
            rows={2}
            value={newEventDesc}
            onChange={(e) => setNewEventDesc(e.target.value)}
            placeholder="Convention theme & stamp rally rules..."
            className="w-full rounded-xl border border-line-strong bg-recess px-3.5 py-2 text-sm text-ink"
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="new-event-start-date"
              className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
            >
              Date
            </label>
            <input
              id="new-event-start-date"
              type="date"
              value={newEventStartDate}
              onChange={(e) => {
                setNewEventStartDate(e.target.value);
                if (newEventEndDate && e.target.value && newEventEndDate < e.target.value) {
                  setNewEventEndDate('');
                }
              }}
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
            />
          </div>
          <div>
            <label
              htmlFor="new-event-end-date"
              className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
            >
              End Date <span className="font-normal normal-case tracking-normal text-ink-muted">(multi-day)</span>
            </label>
            <input
              id="new-event-end-date"
              type="date"
              value={newEventEndDate}
              min={newEventStartDate || undefined}
              disabled={!newEventStartDate}
              onChange={(e) => setNewEventEndDate(e.target.value)}
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink disabled:opacity-50"
            />
          </div>
          <div>
            <label
              htmlFor="new-event-time"
              className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
            >
              Time
            </label>
            <input
              id="new-event-time"
              type="text"
              maxLength={60}
              value={newEventTime}
              onChange={(e) => setNewEventTime(e.target.value)}
              placeholder="e.g. 10:00 – 18:00 WIB"
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
            />
          </div>
          <div>
            <label
              htmlFor="new-event-venue"
              className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
            >
              Location / Venue
            </label>
            <input
              id="new-event-venue"
              type="text"
              maxLength={160}
              value={newEventVenue}
              onChange={(e) => setNewEventVenue(e.target.value)}
              placeholder="e.g. ICE BSD City"
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
            />
          </div>
        </div>
        <section className="space-y-2 rounded-xl border border-line bg-recess/60 p-3">
          <h3 className="text-xs font-bold uppercase tracking-wider text-ink">
            Meetup Locations for this new event
          </h3>
          <div className="flex gap-2">
            <input
              type="text"
              value={newMeetupLocationInput}
              onChange={(e) => setNewMeetupLocationInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addNewMeetupLocation();
                }
              }}
              placeholder="e.g. West Atrium"
              className="min-w-0 flex-1 rounded-lg border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
            />
            <button
              type="button"
              onClick={addNewMeetupLocation}
              className="rounded-lg border border-accent-500/40 px-3 py-2 text-xs font-semibold text-accent-200 hover:bg-accent-500/15"
            >
              Add
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {newMeetupLocations.map((location) => (
              <span
                key={location}
                className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2.5 py-1 text-[11px] text-ink"
              >
                {location}
                <button
                  type="button"
                  disabled={newMeetupLocations.length <= 1}
                  onClick={() =>
                    setNewMeetupLocations((locations) =>
                      locations.filter((item) => item !== location)
                    )
                  }
                  className="text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label={`Remove ${location}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        </section>
        <div className="grid items-end gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="new-event-min-spend"
              className="mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft"
            >
              Min Spend / Stamp
            </label>
            <input
              id="new-event-min-spend"
              type="text"
              inputMode="numeric"
              value={formatIdr(parseIdrInput(newEventMinSpend))}
              onChange={(e) => setNewEventMinSpend(e.target.value)}
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 font-mono text-xs text-ink"
            />
          </div>
          <ScoringFields
            draft={newEventScoring}
            onChange={setNewEventScoring}
            disabled={creatingEvent}
          />
          <div>
            <label className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-ink-soft">
              <KeyRound className="h-3.5 w-3.5 text-warning-400" />
              Global Void PIN
            </label>
            <input
              type="text"
              required
              minLength={4}
              value={newEventPin}
              onChange={(e) => setNewEventPin(e.target.value)}
              className="w-full rounded-xl border border-line-strong bg-recess px-3 py-2 font-mono text-xs text-ink"
            />
          </div>
        </div>
        <CheckInModeField
          name="new-event-check-in-mode"
          value={newEventCheckInMode}
          onChange={setNewEventCheckInMode}
          disabled={creatingEvent}
        />
        <CreateEventTicketingSection
          draft={newEventTicketing}
          onChange={setNewEventTicketing}
          disabled={creatingEvent}
        />
        <button
          type="submit"
          disabled={creatingEvent}
          className="tm-disabled flex w-full items-center justify-center gap-2 rounded-xl bg-success-600 px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-success-500"
        >
          <Plus className="h-4 w-4" />
          {creatingEvent ? 'Creating...' : 'Create Draft Event'}
        </button>
      </form>

      <div className="space-y-3 rounded-2xl border border-line bg-surface/95 p-6 lg:col-span-7">
        <h2 className="text-lg font-bold text-ink">
          All Events ({liveDataset.events.length})
        </h2>
        {liveDataset.events.map((ev) => {
          const pinRevealed = revealedPinEventIds.has(ev.id);
          const ticketCount = ticketCountByEvent.get(ev.id) ?? 0;
          const boothCodeCount = boothCodeCountByEvent.get(ev.id) ?? 0;
          const externalProvider = externalTicketingProviderName(ev);
          const ticketCta = eventTicketCta({
            archived: ev.status === 'archived',
            providerName: externalProvider,
            ticketCount,
            boothCodeCount,
            justCreated: ticketCtaEventId === ev.id,
            openEntry: isOpenEvent(ev),
          });
          const checkInMode = isOpenEvent(ev) ? 'open' : 'ticket_required';
          const editingCheckIn = editingCheckInEventId === ev.id;
          const editingMeetups = editingMeetupEventId === ev.id;
          const scoringDraft = scoringEdit?.eventId === ev.id ? scoringEdit.draft : null;
          return (
            <div
              key={ev.id}
              className={`rounded-xl border bg-recess/70 p-4 ${
                ticketCtaEventId === ev.id ? 'border-success-500/50' : 'border-line'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-bold text-ink">{ev.name}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                        ev.status === 'active'
                          ? 'bg-success-500/20 text-success-300'
                          : ev.status === 'draft'
                            ? 'bg-accent-500/20 text-brand-highlight'
                            : 'bg-raised text-ink-muted'
                      }`}
                    >
                      {ev.status}
                    </span>
                    {ev.ticketing_provider_type && (
                      <button
                        type="button"
                        onClick={() => onOpenTicketing(ev.id)}
                        data-testid="event-ticketing-badge"
                        title="Open Ticket Verification for this event"
                        className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-surface px-2 py-0.5 text-[10px] font-semibold text-ink hover:bg-raised"
                      >
                        <ShieldCheck className="h-3 w-3" aria-hidden="true" />
                        {TICKETING_BADGE_LABELS[ev.ticketing_provider_type]}
                        {!ev.ticketing_enabled && <span className="text-ink-muted">· off</span>}
                      </button>
                    )}
                  </div>
                  <EventScheduleMeta event={ev} className="mt-1" />
                  <p className="mt-1 flex flex-wrap items-center gap-1 text-xs text-ink-muted">
                    Min Stamp: {formatIdr(ev.min_stamp_spend_idr)} &middot;{' '}
                    <span data-testid="event-ticket-summary">
                      {eventTicketSummary(externalProvider, ticketCount, boothCodeCount)}
                    </span>{' '}
                    &middot; Void PIN:
                    <code className="font-mono text-warning-300">
                      {pinRevealed ? ev.admin_void_pin : '••••••'}
                    </code>
                    <button
                      type="button"
                      onClick={() => togglePinReveal(ev.id)}
                      className="rounded p-0.5 text-ink-muted hover:text-ink"
                      aria-label={pinRevealed ? `Hide void PIN for ${ev.name}` : `Show void PIN for ${ev.name}`}
                      title={pinRevealed ? 'Hide PIN' : 'Show PIN'}
                    >
                      {pinRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    </button>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => openMeetupEditor(ev)}
                    aria-expanded={editingMeetups}
                    className="inline-flex items-center gap-1 rounded-xl border border-line-strong px-3 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
                  >
                    <MapPin className="h-3.5 w-3.5 text-info-400" />
                    Meetup Locations ({ev.meetup_locations.length})
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition ${editingMeetups ? 'rotate-180' : ''}`}
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleCheckInEditor(ev)}
                    aria-expanded={editingCheckIn}
                    className="inline-flex items-center gap-1 rounded-xl border border-line-strong px-3 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
                  >
                    <DoorOpen className="h-3.5 w-3.5 text-ink-muted" />
                    {CHECK_IN_MODE_LABELS[checkInMode]}
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition ${editingCheckIn ? 'rotate-180' : ''}`}
                    />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleScoringEditor(ev)}
                    aria-expanded={scoringDraft !== null}
                    className="inline-flex items-center gap-1 rounded-xl border border-line-strong px-3 py-2 text-xs font-semibold text-ink-soft hover:bg-raised"
                  >
                    <Trophy className="h-3.5 w-3.5 text-gold-ink" />
                    Scoring
                    <ChevronDown
                      className={`h-3.5 w-3.5 transition ${scoringDraft ? 'rotate-180' : ''}`}
                    />
                  </button>
                  {ev.status === 'draft' && (
                    <button
                      type="button"
                      onClick={() => void handleSetEventStatus(ev, 'active')}
                      className="inline-flex items-center gap-1 rounded-xl bg-success-600 px-3.5 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Start Event
                    </button>
                  )}
                  {ev.status === 'active' && (
                    <button
                      type="button"
                      onClick={() => void handleSetEventStatus(ev, 'archived')}
                      className="inline-flex items-center gap-1 rounded-xl border border-warning-500/40 bg-warning-500/15 px-3.5 py-2 text-xs font-bold text-warning-200 hover:bg-warning-500/25"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      End &amp; Archive
                    </button>
                  )}
                </div>
              </div>

              {ticketCta.kind === 'external' && (
                <div
                  data-testid="event-external-ticketing-strip"
                  className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-info-500/30 bg-info-500/10 px-3 py-2 text-xs"
                >
                  <span className="flex items-start gap-1.5 text-info-200">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    {ticketCta.message}
                  </span>
                  <button
                    type="button"
                    onClick={() => goToTicketGenerator(ev.id)}
                    className="inline-flex items-center gap-1 rounded-lg border border-info-500/40 px-3 py-1.5 font-semibold text-info-200 hover:bg-info-500/15"
                  >
                    {ticketCta.buttonLabel}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {ticketCta.kind === 'local' && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-success-500/30 bg-success-500/10 px-3 py-2 text-xs">
                  <span className="text-success-200">{ticketCta.message}</span>
                  <button
                    type="button"
                    onClick={() => goToTicketGenerator(ev.id)}
                    className="inline-flex items-center gap-1 rounded-lg bg-success-600 px-3 py-1.5 font-bold text-on-brand hover:bg-success-500"
                  >
                    <Ticket className="h-3.5 w-3.5" />
                    {ticketCta.buttonLabel}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {editingCheckIn && (
                <div className="mt-3 space-y-2 rounded-lg border border-line-strong bg-surface/95 p-3">
                  <CheckInModeField
                    name={`check-in-mode-${ev.id}`}
                    value={checkInMode}
                    onChange={(mode) => void handleSetCheckInMode(ev, mode)}
                    disabled={savingCheckInMode}
                  />
                  <p className="text-[11px] text-ink-muted">
                    Saved right away. Visitors who already joined keep their pass in both modes.
                    {ev.ticketing_enabled && ' Open entry skips this event’s live ticket verification.'}
                  </p>
                </div>
              )}

              {scoringDraft && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveScoring();
                  }}
                  className="mt-3 space-y-3 rounded-lg border border-line-strong bg-surface/95 p-3"
                >
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-ink">
                    Leaderboard scoring &mdash; {ev.name}
                  </p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <ScoringFields
                      draft={scoringDraft}
                      onChange={(draft) => setScoringEdit({ eventId: ev.id, draft })}
                      disabled={savingScoring}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] text-ink-muted">
                      Applies to every sale so far, so ranks can change.
                    </p>
                    <button
                      type="submit"
                      disabled={savingScoring}
                      className="tm-btn-primary tm-disabled min-h-[40px] px-4 text-xs"
                    >
                      {savingScoring ? 'Saving...' : 'Save Scoring'}
                    </button>
                  </div>
                </form>
              )}

              {editingMeetups && (
                <div className="mt-3 space-y-2 rounded-lg border border-info-500/30 bg-surface/95 p-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-info-300">
                    Edit meetup locations &mdash; {ev.name}
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={meetupLocationInput}
                      onChange={(e) => setMeetupLocationInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          addMeetupLocation();
                        }
                      }}
                      placeholder="e.g. Gaming Arena"
                      aria-label={`New meetup location for ${ev.name}`}
                      className="min-w-0 flex-1 rounded-lg border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
                    />
                    <button
                      type="button"
                      onClick={addMeetupLocation}
                      className="rounded-lg border border-accent-500/40 px-3 py-2 text-xs font-semibold text-accent-200 hover:bg-accent-500/15"
                    >
                      Add
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {meetupLocationsDraft.map((location) => (
                      <span
                        key={location}
                        className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-recess px-2.5 py-1 text-[11px] text-ink"
                      >
                        {location}
                        <button
                          type="button"
                          disabled={meetupLocationsDraft.length <= 1}
                          onClick={() =>
                            setMeetupLocationsDraft((locations) =>
                              locations.filter((item) => item !== location)
                            )
                          }
                          className="text-ink-muted hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
                          aria-label={`Remove ${location}`}
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingMeetupEventId(null)}
                      className="rounded-lg border border-line-strong px-3 py-1.5 text-xs font-semibold text-ink-soft hover:bg-raised"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSaveMeetupLocations()}
                      disabled={savingMeetupLocations}
                      className="tm-disabled rounded-lg bg-info-600 px-3 py-1.5 text-xs font-bold text-on-brand hover:bg-info-500"
                    >
                      {savingMeetupLocations ? 'Saving...' : 'Save Locations'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
