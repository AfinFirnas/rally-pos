import React, { useState } from 'react';
import { Archive, CalendarDays, Camera, QrCode, Stamp, Trophy, type LucideIcon } from 'lucide-react';
import { useDeadlineClock } from '../../../lib/useNow';
import { absoluteApiUrl } from '../../../services/api/http';
import type { PublicEvent } from '../../landing/publicEvents';
import { eventStartMs, spotlightStatus, type SpotlightStatus } from '../eventCountdown';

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

/** Behind a banner: its blurred copy thins out at the edges, which the drawn artwork's colors would tint. */
const frameClass = (url: string | null) => `relative overflow-hidden ${url ? 'bg-black' : 'event-spotlight-banner'}`;

/** What the picture area needs to know about an event. */
export type BannerEvent = Pick<PublicEvent, 'name' | 'banner_url'>;

/** The banner to show: null without one, or when it is the address that did not load. */
export const shownBannerUrl = (event: BannerEvent, failedUrl: string | null): string | null =>
  event.banner_url && event.banner_url !== failedUrl ? event.banner_url : null;

interface ShownBanner {
  /** Null: the drawn artwork is shown. */
  url: string | null;
  onFail: (url: string) => void;
}

/** For the card around the picture: a banner moves what the drawn artwork carries into the card. */
export function useShownBanner(event: BannerEvent): ShownBanner {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return { url: shownBannerUrl(event, failedUrl), onFail: setFailedUrl };
}

interface BannerPictureProps {
  name: string;
  url: string;
  onFail: (url: string) => void;
  /** Visible right away on opening the page. */
  eager?: boolean;
}

/**
 * The whole banner, whatever its shape: never cropped, because posters carry
 * text up to their edges. A blurred copy of it fills the room it leaves.
 */
export const BannerPicture: React.FC<BannerPictureProps> = ({ name, url, onFail, eager = false }) => {
  const shared = {
    src: absoluteApiUrl(url),
    loading: eager ? 'eager' : 'lazy',
    decoding: 'async',
    draggable: false,
  } as const;
  return (
    <>
      <img
        {...shared}
        alt=""
        aria-hidden="true"
        className="absolute inset-0 h-full w-full scale-110 object-cover blur-2xl brightness-75"
      />
      <img
        {...shared}
        alt={name}
        onError={() => onFail(url)}
        className="absolute inset-0 h-full w-full object-contain object-center"
      />
    </>
  );
};

/** A small picture of the banner, or the drawn artwork, filling the box that `className` sizes. */
export const EventBannerPreview: React.FC<{ event: BannerEvent; className: string; thumbnail?: boolean }> = ({
  event,
  className,
  thumbnail = false,
}) => {
  const banner = useShownBanner(event);
  return (
    <div className={`${frameClass(banner.url)} ${className}`}>
      {banner.url ? (
        <BannerPicture name={event.name} url={banner.url} onFail={banner.onFail} />
      ) : (
        // Thumbnails leave the artwork out: the colors behind are enough.
        !thumbnail && (
          // The artwork of a full card at half its size.
          <div className="absolute left-0 top-0 h-[200%] w-[200%] origin-top-left scale-50">
            <DrawnArtwork />
          </div>
        )
      )}
    </div>
  );
};

type ScheduledEvent = Pick<PublicEvent, 'date' | 'end_date' | 'time'>;

/** Where the event stands right now, and when it starts if that is still to come. */
export function useEventStatus(event: ScheduledEvent): { status: SpotlightStatus; startMs: number | null } {
  const startMs = eventStartMs(event);
  const status = spotlightStatus(event, useDeadlineClock(startMs === null ? [] : [startMs]));
  return { status, startMs: status === 'countdown' ? startMs : null };
}

interface EventStatusPillProps {
  event: ScheduledEvent;
  /** Archived: the dates no longer matter. */
  past?: boolean;
  /** On the drawn artwork; otherwise among the card's badges. */
  onArtwork?: boolean;
}

/** "LIVE NOW", or what applies. */
export const EventStatusPill: React.FC<EventStatusPillProps> = ({ event, past = false, onArtwork = false }) => {
  const { status } = useEventStatus(event);
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full text-xs font-semibold ${
        onArtwork
          ? 'event-spotlight-chip relative self-start px-3 py-1'
          : 'border border-line bg-raised px-2.5 py-0.5 text-ink'
      }`}
    >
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
  );
};

interface EventBannerProps {
  event: BannerEvent & ScheduledEvent;
  /** From useShownBanner: the card shows the status itself while there is one. */
  banner: ShownBanner;
  /** The box: its height and padding. */
  className: string;
  eager?: boolean;
  /** Archived: the dates no longer matter. */
  past?: boolean;
  /** At the bottom of the drawn artwork. */
  children?: React.ReactNode;
}

/** The picture area of an event card. Only the drawn artwork has anything on top of it. */
export const EventBanner: React.FC<EventBannerProps> = ({ event, banner, className, eager, past, children }) => (
  <div className={`${frameClass(banner.url)} flex flex-col justify-between gap-6 ${className}`}>
    {banner.url ? (
      <BannerPicture name={event.name} url={banner.url} onFail={banner.onFail} eager={eager} />
    ) : (
      <>
        <DrawnArtwork />
        <EventStatusPill event={event} past={past} onArtwork />
        {children && <div className="relative">{children}</div>}
      </>
    )}
  </div>
);
