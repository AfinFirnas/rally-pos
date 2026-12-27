import React, { useState } from 'react';
import { Archive, CalendarDays, Camera, QrCode, Stamp, Trophy, type LucideIcon } from 'lucide-react';
import { useDeadlineClock } from '../../../lib/useNow';
import { absoluteApiUrl } from '../../../services/api/http';
import type { PublicEvent } from '../../landing/publicEvents';
import { eventStartMs, spotlightStatus } from '../eventCountdown';

// The picture of an event: the banner its organizer uploaded or, without one,
// drawn artwork: theme colors (index.css, .event-spotlight-banner) with the
// four things RallyPOS does as stamps.

const BANNER_STAMPS: ReadonlyArray<{ icon: LucideIcon; className: string }> = [
  { icon: QrCode, className: 'right-[6%] top-[12%] h-20 w-20 rotate-12 sm:h-24 sm:w-24' },
  { icon: Camera, className: 'right-[30%] top-[30%] h-16 w-16 -rotate-6 max-[419px]:hidden' },
  { icon: Trophy, className: 'right-[4%] bottom-[14%] h-16 w-16 -rotate-12 max-[419px]:hidden' },
  { icon: Stamp, className: 'right-[24%] -bottom-4 h-24 w-24 rotate-6' },
];

const DrawnArtwork: React.FC = () => (
  <>
    {BANNER_STAMPS.map(({ icon: Icon, className }, i) => (
      <span
        key={i}
        className={`event-spotlight-stamp absolute flex items-center justify-center rounded-2xl ${className}`}
        aria-hidden="true"
      >
        <Icon className="h-1/2 w-1/2" />
      </span>
    ))}
  </>
);

/** What the picture area needs to know about an event. */
export type BannerEvent = Pick<PublicEvent, 'name' | 'banner_url'>;

interface BannerPictureProps {
  event: BannerEvent;
  /** The address that did not load, if any. */
  failedUrl: string | null;
  onFail: (url: string) => void;
  /** Visible right away on opening the page. */
  eager?: boolean;
  /** Instead of a banner. Thumbnails leave it out: the colors behind are enough. */
  fallback?: React.ReactNode;
  /** Shown over the banner only: the shade behind the status. */
  shade?: React.ReactNode;
}

export const BannerPicture: React.FC<BannerPictureProps> = ({
  event,
  failedUrl,
  onFail,
  eager = false,
  fallback = null,
  shade,
}) => {
  const url = event.banner_url;
  if (!url || url === failedUrl) return <>{fallback}</>;
  return (
    <>
      <img
        src={absoluteApiUrl(url)}
        alt={event.name}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        draggable={false}
        onError={() => onFail(url)}
        className="absolute inset-0 h-full w-full object-cover object-center"
      />
      {shade}
    </>
  );
};

/** A small picture of the banner, or the drawn artwork, filling the box that `className` sizes. */
export const EventBannerPreview: React.FC<{ event: BannerEvent; className: string; thumbnail?: boolean }> = ({
  event,
  className,
  thumbnail = false,
}) => {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <div className={`event-spotlight-banner relative overflow-hidden ${className}`}>
      <BannerPicture
        event={event}
        failedUrl={failedUrl}
        onFail={setFailedUrl}
        fallback={
          thumbnail ? null : (
            // The artwork of a full card at half its size.
            <div className="absolute left-0 top-0 h-[200%] w-[200%] origin-top-left scale-50">
              <DrawnArtwork />
            </div>
          )
        }
      />
    </div>
  );
};

interface EventBannerProps {
  event: BannerEvent & Pick<PublicEvent, 'date' | 'end_date' | 'time'>;
  /** The box: its height and padding. */
  className: string;
  eager?: boolean;
  /** Archived: the dates no longer matter. */
  past?: boolean;
  /** Shown at the bottom until the event starts. */
  countdown?: (startMs: number) => React.ReactNode;
}

/** The picture area of an event card, with "LIVE NOW" (or what applies) on top. */
export const EventBanner: React.FC<EventBannerProps> = ({ event, className, eager, past = false, countdown }) => {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const startMs = eventStartMs(event);
  const status = spotlightStatus(event, useDeadlineClock(startMs === null ? [] : [startMs]));
  const footer = !past && status === 'countdown' && startMs !== null ? countdown?.(startMs) : null;
  return (
    <div className={`event-spotlight-banner relative flex flex-col justify-between gap-6 overflow-hidden ${className}`}>
      <BannerPicture
        event={event}
        failedUrl={failedUrl}
        onFail={setFailedUrl}
        eager={eager}
        fallback={<DrawnArtwork />}
        shade={<span className="event-banner-shade absolute inset-x-0 top-0 h-20" aria-hidden="true" />}
      />
      <span className="event-spotlight-chip relative inline-flex items-center gap-1.5 self-start rounded-full px-3 py-1 text-xs font-semibold">
        {past ? (
          <>
            <Archive className="h-3.5 w-3.5" aria-hidden="true" />
            Past Event
          </>
        ) : status === 'live' ? (
          <>
            <span className="event-spotlight-pulse h-2 w-2 rounded-full" aria-hidden="true" />
            LIVE NOW
          </>
        ) : (
          <>
            <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />
            {status === 'countdown' ? 'Upcoming' : 'Still Open'}
          </>
        )}
      </span>
      {footer && <div className="relative">{footer}</div>}
    </div>
  );
};
