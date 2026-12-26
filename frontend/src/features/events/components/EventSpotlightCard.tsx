import React from 'react';
import { CalendarDays, Camera, Clock, MapPin, QrCode, Stamp, Store, Ticket, Trophy, type LucideIcon } from 'lucide-react';
import { useDeadlineClock, useNow } from '../../../lib/useNow';
import { showsBoothCount, type PublicEvent } from '../../landing/publicEvents';
import { countdownParts, eventStartMs, spotlightStatus } from '../eventCountdown';
import { formatEventDateRange } from '../eventSchedule';

// The only event on the list gets the full width. Events have no banner image,
// so the banner is drawn: theme colors (index.css, .event-spotlight-banner)
// with the four things RallyPOS does as stamps.

const BANNER_STAMPS: ReadonlyArray<{ icon: LucideIcon; className: string }> = [
  { icon: QrCode, className: 'right-[6%] top-[12%] h-20 w-20 rotate-12 sm:h-24 sm:w-24' },
  { icon: Camera, className: 'right-[30%] top-[30%] h-16 w-16 -rotate-6 max-[419px]:hidden' },
  { icon: Trophy, className: 'right-[4%] bottom-[14%] h-16 w-16 -rotate-12 max-[419px]:hidden' },
  { icon: Stamp, className: 'right-[24%] -bottom-4 h-24 w-24 rotate-6' },
];

const Countdown: React.FC<{ startMs: number }> = ({ startMs }) => {
  const parts = countdownParts(startMs, useNow());
  const cells: ReadonlyArray<[number, string]> = [
    [parts.days, 'days'],
    [parts.hours, 'hrs'],
    [parts.minutes, 'min'],
    [parts.seconds, 'sec'],
  ];
  return (
    <div role="timer" aria-label={`Starts in ${parts.days} days, ${parts.hours} hours and ${parts.minutes} minutes`}>
      <p className="text-xs font-semibold" aria-hidden="true">
        Starts in
      </p>
      <div className="mt-1.5 flex gap-1.5" aria-hidden="true">
        {cells.map(([value, unit]) => (
          <span key={unit} className="event-spotlight-chip min-w-[3.25rem] rounded-xl px-2 py-1.5 text-center">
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

const SpotlightBanner: React.FC<{ event: PublicEvent }> = ({ event }) => {
  const startMs = eventStartMs(event);
  const status = spotlightStatus(event, useDeadlineClock(startMs === null ? [] : [startMs]));
  return (
    <div className="event-spotlight-banner relative flex min-h-[196px] flex-col justify-between gap-6 overflow-hidden p-5 sm:p-6 lg:min-h-[280px]">
      {BANNER_STAMPS.map(({ icon: Icon, className }, i) => (
        <span
          key={i}
          className={`event-spotlight-stamp absolute flex items-center justify-center rounded-2xl ${className}`}
          aria-hidden="true"
        >
          <Icon className="h-1/2 w-1/2" />
        </span>
      ))}
      <span className="event-spotlight-chip relative inline-flex items-center gap-1.5 self-start rounded-full px-3 py-1 text-xs font-semibold">
        {status === 'live' ? (
          <>
            <span className="event-spotlight-pulse h-2 w-2 rounded-full bg-success-400" aria-hidden="true" />
            LIVE NOW
          </>
        ) : (
          <>
            <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
            {status === 'countdown' ? 'Upcoming' : 'Still Open'}
          </>
        )}
      </span>
      {status === 'countdown' && startMs !== null && (
        <div className="relative">
          <Countdown startMs={startMs} />
        </div>
      )}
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
  return (
    <article className="sky-glass grid w-full overflow-hidden lg:grid-cols-2" data-event-spotlight="">
      <SpotlightBanner event={event} />
      <div className="flex min-w-0 flex-col gap-4 p-5 sm:p-6 lg:p-8">
        {(badges || event.ticketing_label) && (
          <div className="flex flex-wrap items-center gap-2">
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
        {children}
        <div className="mt-auto pt-1">{actions}</div>
      </div>
    </article>
  );
};
