import React from 'react';
import { CalendarDays, Clock, MapPin, Store, Ticket, type LucideIcon } from 'lucide-react';
import { useNow } from '../../../lib/useNow';
import { showsBoothCount, type PublicEvent } from '../../landing/publicEvents';
import { countdownParts } from '../eventCountdown';
import { formatEventDateRange } from '../eventSchedule';
import { EventBanner, EventStatusPill, useEventStatus, useShownBanner } from './EventBanner';

// The only event on the list gets the full width, with a countdown until it starts.

const Countdown: React.FC<{ startMs: number; onArtwork: boolean }> = ({ startMs, onArtwork }) => {
  const parts = countdownParts(startMs, useNow());
  const cells: ReadonlyArray<[number, string]> = [
    [parts.days, 'days'],
    [parts.hours, 'hrs'],
    [parts.minutes, 'min'],
    [parts.seconds, 'sec'],
  ];
  const chip = onArtwork ? 'event-spotlight-chip' : 'border border-line bg-raised text-ink';
  return (
    <div role="timer" aria-label={`Starts in ${parts.days} days, ${parts.hours} hours and ${parts.minutes} minutes`}>
      <p className={`${chip} inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold`} aria-hidden="true">
        Starts in
      </p>
      <div className="mt-1.5 flex gap-1.5" aria-hidden="true">
        {cells.map(([value, unit]) => (
          <span key={unit} className={`${chip} min-w-[3.25rem] rounded-xl px-2 py-1.5 text-center`}>
            <span className="block text-xl font-semibold leading-tight tabular-nums">
              {String(value).padStart(2, '0')}
            </span>
            <span className="block text-[11px] font-medium">{unit}</span>
          </span>
        ))}
      </div>
    </div>
  );
};

interface EventSpotlightCardProps {
  event: PublicEvent;
  /** The card's place in the page outline. */
  heading?: 'h2' | 'h3';
  /** Small labels above the name, e.g. "Joined". */
  badges?: React.ReactNode;
  /** Buttons or links that open the event. */
  actions: React.ReactNode;
  /** The event in numbers and the viewer's pass. Takes over the booth count. */
  children?: React.ReactNode;
}

export const EventSpotlightCard: React.FC<EventSpotlightCardProps> = ({
  event,
  heading: Heading = 'h3',
  badges,
  actions,
  children,
}) => {
  const facts: ReadonlyArray<[string, LucideIcon, string | null]> = [
    ['Date', CalendarDays, formatEventDateRange(event.date, event.end_date)],
    ['Time', Clock, event.time],
    ['Venue', MapPin, event.location],
    ['Booths', Store, !children && showsBoothCount(event.booth_count) ? `${event.booth_count} booths` : null],
  ];
  const banner = useShownBanner(event);
  const { startMs } = useEventStatus(event);
  const countdown = startMs !== null && <Countdown startMs={startMs} onArtwork={!banner.url} />;
  return (
    <article
      className={`sky-glass grid w-full overflow-hidden ${banner.url ? 'lg:grid-cols-[1.2fr_1fr]' : 'lg:grid-cols-2'}`}
      data-event-spotlight=""
    >
      <EventBanner
        event={event}
        banner={banner}
        eager
        className={banner.url ? 'aspect-video w-full self-stretch' : 'min-h-[196px] p-5 sm:p-6 lg:min-h-[280px]'}
      >
        {countdown}
      </EventBanner>
      <div className="flex min-w-0 flex-col gap-4 p-5 sm:p-6 lg:p-8">
        {(banner.url || badges || event.ticketing_label) && (
          <div className="flex flex-wrap items-center gap-2">
            {banner.url && <EventStatusPill event={event} />}
            {badges}
            {event.ticketing_label && (
              <span className="landing-eyebrow inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold">
                <Ticket className="h-3 w-3" aria-hidden="true" />
                {event.ticketing_label}
              </span>
            )}
          </div>
        )}
        <div>
          <Heading className="text-2xl font-semibold tracking-tight text-ink [overflow-wrap:anywhere] [text-wrap:balance] sm:text-3xl">
            {event.name}
          </Heading>
          {event.description && (
            <p className="mt-2 line-clamp-4 text-sm leading-relaxed text-ink-muted sm:text-base">{event.description}</p>
          )}
        </div>
        <dl className="grid gap-2 text-sm text-ink-soft sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
          {facts.map(
            ([label, Icon, value]) =>
              value && (
                <div key={label} className="flex min-w-0 items-start gap-2">
                  <dt className="sr-only">{label}</dt>
                  <Icon className="mt-0.5 h-4 w-4 shrink-0 text-ink-dim" aria-hidden="true" />
                  <dd className="min-w-0 tabular-nums [overflow-wrap:anywhere]">{value}</dd>
                </div>
              )
          )}
        </dl>
        {banner.url && countdown}
        {children}
        <div className="mt-auto pt-1">{actions}</div>
      </div>
    </article>
  );
};
