import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Calendar,
  CheckCircle2,
  QrCode,
  Sparkles,
  Store,
  Ticket,
  Users,
} from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { listDemoTickets } from '../../../lib/demoTickets';
import { showsBoothCount, toPublicEvent, type PublicEvent } from '../../landing/publicEvents';
import { isOpenEvent } from '../attendance';
import { EventCheckInModal } from '../components/EventCheckInModal';
import { EventBanner, EventStatusPill, useShownBanner } from '../components/EventBanner';
import { EventSpotlightCard } from '../components/EventSpotlightCard';
import { EventScheduleMeta } from '../../../components/EventScheduleMeta';
import { JoinBoothModal } from '../components/JoinBoothModal';
import { findUserBrands } from '../../../lib/booths';
import { formatIdr } from '../../sales/ledgerEngine';
import { isMerchant } from '../../identity/roles';
import type { Event } from '../../../types/types';

interface EventGridCardProps {
  event: Event;
  /** The same event as its picture needs it. */
  poster: PublicEvent;
  badge: React.ReactNode;
  actions: React.ReactNode;
  children: React.ReactNode;
}

const EventGridCard: React.FC<EventGridCardProps> = ({ event: ev, poster, badge, actions, children }) => {
  const past = ev.status !== 'active';
  const banner = useShownBanner(poster);
  return (
    <article
      className={`flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-surface transition hover:border-line-strong ${
        past ? 'opacity-90' : ''
      }`}
    >
      <EventBanner event={poster} banner={banner} past={past} className="aspect-video p-4" />
      <div className="flex flex-1 flex-col justify-between p-5 sm:p-6">
        <div>
          {(banner.url || badge) && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {banner.url && <EventStatusPill event={poster} past={past} />}
              {badge}
            </div>
          )}
          <h2 className="text-xl font-semibold text-ink">{ev.name}</h2>
          <EventScheduleMeta event={ev} className="mt-1.5" />
          <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">{ev.description}</p>

          <div className="mt-4">{children}</div>
        </div>

        <div className="mt-5">{actions}</div>
      </div>
    </article>
  );
};

export const EventsDirectoryPage: React.FC = () => {
  const {
    currentUser,
    dataset,
    getParticipantForEvent,
    getBoothForEvent,
    setActiveEventId,
    activeViewMode,
  } = useApp();
  const navigate = useNavigate();

  const [checkInTargetEvent, setCheckInTargetEvent] = useState<Event | null>(null);
  const [boothTargetEvent, setBoothTargetEvent] = useState<Event | null>(null);

  // Phase 11: a Tenant brand is account-level; each event booth is joined here.
  const hasTenantBrand = useMemo(
    () =>
      Boolean(currentUser && isMerchant(currentUser) && findUserBrands(dataset, currentUser.id).length > 0),
    [currentUser, dataset]
  );
  const tenantMode = activeViewMode === 'merchant';

  const { activeEvents, archivedEvents } = useMemo(() => {
    const live = dataset.events.filter((e) => e.status === 'active');
    // Events the user is checked into (pass or booth, same rule as the card's
    // joined state) come first. Partitioning keeps the existing order within
    // each group.
    const isJoined = (e: Event) => Boolean(getParticipantForEvent(e.id) || getBoothForEvent(e.id));
    return {
      activeEvents: [...live.filter(isJoined), ...live.filter((e) => !isJoined(e))],
      archivedEvents: dataset.events.filter((e) => e.status === 'archived'),
    };
  }, [dataset.events, getParticipantForEvent, getBoothForEvent]);

  const hasLiveBooth = activeEvents.some((e) => Boolean(getBoothForEvent(e.id)));

  // Only advertise demo codes that can still be claimed at a live event.
  const claimableDemoCodes = useMemo(
    () =>
      activeEvents.flatMap((ev) =>
        listDemoTickets(dataset.ticket_uids, ev.id, currentUser?.id).filter(
          (t) => t.status === 'available'
        )
      ),
    [activeEvents, dataset.ticket_uids, currentUser?.id]
  );

  const handleEnterJoinedEvent = (eventId: string) => {
    setActiveEventId(eventId);
    navigate(`/event/${eventId}`);
  };

  const renderEventCard = (ev: Event, spotlight = false) => {
    const participant = getParticipantForEvent(ev.id);
    const booth = getBoothForEvent(ev.id);
    const isJoined = Boolean(participant || booth);
    const eventBooths = dataset.tenant_events.filter((te) => te.event_id === ev.id);
    const visitorCount =
      ev.participants_count ?? dataset.event_participants.filter((p) => p.event_id === ev.id).length;
    const participantStamps = participant
      ? dataset.stamps.filter(
          (s) => s.event_id === ev.id && s.participant_id === participant.id
        )
      : [];

    const totalStampSlots = eventBooths.length + 1;
    const canJoinAsBooth = hasTenantBrand && ev.status === 'active' && !booth;
    const countBooths = showsBoothCount(eventBooths.length);

    const badge = isJoined ? (
      <span className="inline-flex items-center gap-1 rounded-md border border-line bg-raised px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
        <CheckCircle2 className="h-3.5 w-3.5" />
        {isOpenEvent(ev) ? 'Joined' : 'Checked In'}
      </span>
    ) : ev.status === 'active' && isOpenEvent(ev) ? (
      <span className="rounded-md border border-line bg-raised px-1.5 py-0.5 text-[11px] font-medium text-ink-muted">
        No ticket code needed
      </span>
    ) : null;

    const details = (
      <div>
        <div
          className={`grid gap-2 rounded-xl border border-line bg-recess p-3 text-xs tabular-nums ${
            countBooths ? 'grid-cols-3' : 'grid-cols-2'
          }`}
        >
          <div>
            <span className="flex items-center gap-1 text-ink-dim">
              <Users className="h-3.5 w-3.5" />
              Visitors
            </span>
            <p className="mt-0.5 font-semibold text-ink">{visitorCount}</p>
          </div>
          {countBooths && (
            <div>
              <span className="flex items-center gap-1 text-ink-dim">
                <Store className="h-3.5 w-3.5" />
                Booths
              </span>
              <p className="mt-0.5 font-semibold text-ink">{eventBooths.length}</p>
            </div>
          )}
          <div>
            <span className="text-ink-dim">Stamp Min</span>
            <p className="mt-0.5 font-semibold text-ink">
              {formatIdr(ev.min_stamp_spend_idr)}
            </p>
          </div>
        </div>

        {participant && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-xs tabular-nums">
            <div className="flex items-center gap-2 text-ink-muted">
              <QrCode className="h-4 w-4 text-ink-dim" />
              <span>
                Pass ID: <strong className="font-mono font-semibold text-ink">{participant.qr_code}</strong>
              </span>
            </div>
            <span className="font-semibold text-ink">
              Stamps: {participantStamps.length}/{totalStampSlots}
            </span>
          </div>
        )}

        {booth && (
          <div className="mt-2 rounded-xl border border-line bg-raised px-3.5 py-2 text-xs text-ink-muted">
            Your Booth: <strong className="font-semibold text-ink">{booth.booth_number}</strong> &middot; {booth.brand_name}
          </div>
        )}
      </div>
    );

    const actions = (
      <div className="space-y-2">
        {canJoinAsBooth && (
          <button
            type="button"
            onClick={() => setBoothTargetEvent(ev)}
            className={`${
              tenantMode ? 'tm-btn-primary' : 'tm-btn-ghost'
            } min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm`}
          >
            <Store className="h-4 w-4" aria-hidden="true" />
            <span>Join as Booth</span>
          </button>
        )}
        {isJoined || (ev.status === 'active' && isOpenEvent(ev)) ? (
          <button
            type="button"
            onClick={() => handleEnterJoinedEvent(ev.id)}
            className="tm-btn-primary min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
          >
            <span>Open Event Hub</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        ) : ev.status === 'active' ? (
          <button
            type="button"
            onClick={() => setCheckInTargetEvent(ev)}
            className="tm-btn-ghost min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm"
          >
            <Ticket className="h-4 w-4" />
            <span>Event Check-In</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => handleEnterJoinedEvent(ev.id)}
            className="tm-btn-ghost min-h-[44px] w-full gap-2 px-4 py-2.5 text-sm text-ink-muted hover:text-ink"
          >
            <span>View Past Stamps</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        )}
      </div>
    );

    const poster = toPublicEvent(ev, eventBooths.length);
    if (spotlight) {
      return (
        <EventSpotlightCard
          key={ev.id}
          heading="h3"
          event={poster}
          badges={badge}
          actions={actions}
        >
          {details}
        </EventSpotlightCard>
      );
    }

    return (
      <EventGridCard key={ev.id} event={ev} poster={poster} badge={badge} actions={actions}>
        {details}
      </EventGridCard>
    );
  };

  return (
    <div className="mx-auto max-w-6xl space-y-8 px-4 py-6 sm:py-8">
      {/* Header */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="sky-glass min-w-0 px-4 py-3">
          <p className="text-xs font-semibold text-ink-muted">Convention Directory</p>
          <h1 className="mt-1 text-2xl font-semibold text-ink sm:text-3xl">
            Events &amp; Stamp Rallies
          </h1>
          {tenantMode ? (
            <p className="mt-1 text-sm text-ink-muted">
              Join a live event as a booth with your Booth Event Ticket Code. One Tenant brand can
              run booths at many events.
            </p>
          ) : (
            <p className="mt-1 text-sm text-ink-muted">
              Open an event and show your QR at any booth to collect stamps. Ticketed events ask
              for your Event Ticket Code first.
            </p>
          )}
        </div>

        {claimableDemoCodes.length > 0 && (
          <div className="rounded-xl border border-line bg-surface px-3.5 py-2 text-xs text-ink-muted">
            Demo Codes:
            {claimableDemoCodes.map((t) => (
              <span key={t.code} className="ml-1.5 inline-flex items-center">
                <code
                  className="mr-1 rounded border border-line bg-raised px-1.5 py-0.5 font-mono text-ink"
                >
                  {t.code}
                </code>
                <span className="text-ink-dim">
                  {t.role === 'merchant' ? 'Tenant' : 'Visitor'}
                </span>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Tenant mode with no booth at any live event yet */}
      {tenantMode && hasTenantBrand && !hasLiveBooth && activeEvents.length > 0 && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-2xl border border-line bg-surface p-4 text-sm text-ink-muted sm:p-5"
        >
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-line bg-raised text-ink-muted">
            <Store className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="font-semibold text-ink">Your booth isn&rsquo;t checked into a live event yet</p>
            <p className="mt-1">
              Pick an event below and tap <strong className="text-ink">Join as Booth</strong> with the
              Booth Event Ticket Code and Booth No. from the organizer. Your brand, menu and QRIS
              carry over to every event you join.
            </p>
          </div>
        </div>
      )}

      {/* Live Active Events */}
      <section className="space-y-4">
        <div className="sky-heading">
          <Sparkles className="h-5 w-5 text-ink-muted" />
          <h2 className="text-lg font-semibold text-ink">Live Events</h2>
        </div>
        {activeEvents.length === 1 ? (
          renderEventCard(activeEvents[0], true)
        ) : (
          <div className="grid gap-5 md:grid-cols-2">{activeEvents.map((ev) => renderEventCard(ev))}</div>
        )}
      </section>

      {/* Past Events */}
      {archivedEvents.length > 0 && (
        <section className="space-y-4">
          <div className="sky-heading">
            <Calendar className="h-5 w-5 text-ink-dim" />
            <h2 className="text-lg font-semibold text-ink-muted">Past Events</h2>
          </div>
          <div className="grid gap-5 md:grid-cols-2">
            {archivedEvents.map((ev) => renderEventCard(ev))}
          </div>
        </section>
      )}

      {/* Phase 11: per-event booth check-in for an existing Tenant brand */}
      <JoinBoothModal
        event={boothTargetEvent}
        onClose={() => setBoothTargetEvent(null)}
        onJoined={(joinedEventId) => {
          setBoothTargetEvent(null);
          handleEnterJoinedEvent(joinedEventId);
        }}
      />

      {/* Unified Event Check-In Modal */}
      <EventCheckInModal
        event={checkInTargetEvent}
        isOpen={Boolean(checkInTargetEvent)}
        onClose={() => setCheckInTargetEvent(null)}
        onSuccessEnter={(joinedEventId) => {
          setCheckInTargetEvent(null);
          handleEnterJoinedEvent(joinedEventId);
        }}
      />
    </div>
  );
};