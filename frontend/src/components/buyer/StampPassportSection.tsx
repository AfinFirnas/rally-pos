import React, { memo } from 'react';
import { CheckCircle2, Lock, Sparkles, Zap } from 'lucide-react';
import { formatIdr } from '../../features/sales/ledgerEngine';
import { isBountiesEnabled } from '../../lib/bounties';
import { resolveBoothStampImage } from '../../lib/stampBadge';
import type { Event, EventBooth } from '../../types/types';
import { CountdownText } from './CountdownText';
import { coldBountyEndsAt, type AlbumFilter, type EventStamp } from './buyerUtils';

interface StampPassportSectionProps {
  event: Event;
  eventBooths: readonly EventBooth[];
  filteredBooths: readonly EventBooth[];
  stampedBoothIds: ReadonlySet<string>;
  /** Booths with a running Gold Spotlight. */
  spotlightBoothIds: ReadonlySet<string>;
  /** false = not in this open event yet: the first purchase brings Stamp #1. */
  joined: boolean;
  checkInStamp: EventStamp | null;
  albumFilter: AlbumFilter;
  onFilterChange: (filter: AlbumFilter) => void;
  onSelectBooth: (booth: EventBooth) => void;
}

export const StampPassportSection: React.FC<StampPassportSectionProps> = memo(({
  event,
  eventBooths,
  filteredBooths,
  stampedBoothIds,
  spotlightBoothIds,
  joined,
  checkInStamp,
  albumFilter,
  onFilterChange,
  onSelectBooth,
}) => {
  const filters: ReadonlyArray<{ id: AlbumFilter; label: string }> = [
    { id: 'all', label: `All (${eventBooths.length})` },
    { id: 'unlocked', label: `Stamped (${stampedBoothIds.size})` },
    {
      id: 'remaining',
      label: `Left (${Math.max(0, eventBooths.length - stampedBoothIds.size)})`,
    },
    ...(isBountiesEnabled() ? [{ id: 'bounty', label: 'Gold Spotlight' } as const] : []),
  ];

  const showCheckInCard = albumFilter === 'all' || albumFilter === (joined ? 'unlocked' : 'remaining');

  return (
    <section className="relative overflow-hidden rounded-2xl border border-line bg-surface p-4 shadow-md sm:p-6">
      <span className="sky-strip" aria-hidden="true" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-bold text-ink sm:text-lg">
            <Sparkles className="h-4 w-4 text-success-400" />
            Stamp Passport &amp; Booths
          </h2>
          <p className="mt-0.5 text-xs text-ink-muted">
            Spend{' '}
            <strong className="text-success-300 tabular-nums">
              {formatIdr(event.min_stamp_spend_idr)}
            </strong>{' '}
            at a booth to stamp its 1:1 badge. Tap any booth for booth details.
          </p>
        </div>

        <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-xl border border-line bg-recess p-1 text-xs">
          {filters.map((filter) => (
            <button
              key={filter.id}
              type="button"
              onClick={() => onFilterChange(filter.id)}
              className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1 font-semibold transition ${
                albumFilter === filter.id
                  ? 'bg-brand text-on-brand'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              {filter.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {showCheckInCard && (joined ? <CheckInStampCard checkInStamp={checkInStamp} /> : <FirstPurchaseCard />)}

        {filteredBooths.map((booth) => (
          <BoothStampCard
            key={booth.id}
            booth={booth}
            minSpendIdr={event.min_stamp_spend_idr}
            unlocked={stampedBoothIds.has(booth.id)}
            inSpotlight={spotlightBoothIds.has(booth.id)}
            onSelect={onSelectBooth}
          />
        ))}
      </div>
    </section>
  );
});
StampPassportSection.displayName = 'StampPassportSection';

interface BoothStampCardProps {
  booth: EventBooth;
  minSpendIdr: number;
  unlocked: boolean;
  inSpotlight: boolean;
  onSelect: (booth: EventBooth) => void;
}

const BoothStampCard: React.FC<BoothStampCardProps> = memo(
  ({ booth, minSpendIdr, unlocked, inSpotlight, onSelect }) => {
    const stampImg = resolveBoothStampImage(
      booth.resolved_stamp_image_url,
      booth.booth_number,
      booth.brand_name
    );
    const spotlightEndsAt = inSpotlight ? coldBountyEndsAt(booth) : null;

    return (
      <button
        type="button"
        onClick={() => onSelect(booth)}
        className={`contain-item group flex flex-col items-center justify-between rounded-2xl border p-3 text-center transition-colors ${
          inSpotlight
            ? 'border-warning-400/80 bg-surface bg-gradient-to-b from-warning-950/40 via-surface to-recess'
            : unlocked
              ? 'border-success-500/60 bg-surface bg-gradient-to-b from-success-950/25 to-recess'
              : 'border-line bg-recess/70 hover:border-line-strong'
        }`}
      >
        <div className="flex w-full items-center justify-between gap-1 text-[11px] font-semibold">
          <span className="font-mono text-ink-soft">{booth.booth_number}</span>
          {inSpotlight ? (
            <span className="inline-flex items-center gap-0.5 text-warning-300">
              <Zap className="h-3 w-3" />
              Spotlight
            </span>
          ) : unlocked ? (
            <span className="inline-flex items-center gap-0.5 text-success-300">
              <CheckCircle2 className="h-3 w-3" />
              Stamped
            </span>
          ) : (
            <span className="text-ink-dim">Locked</span>
          )}
        </div>

        <div
          className={`relative my-2.5 aspect-square w-full max-w-[96px] overflow-hidden rounded-2xl border-2 transition-opacity ${
            inSpotlight
              ? 'border-warning-400'
              : unlocked
                ? 'border-success-400/70'
                : 'border-line opacity-45 grayscale group-hover:opacity-75'
          }`}
        >
          <img
            src={stampImg}
            alt={`${booth.brand_name} stamp`}
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
          />
          {!unlocked && (
            <div className="absolute inset-0 flex items-center justify-center bg-recess/45">
              <Lock className="h-5 w-5 text-ink" />
            </div>
          )}
        </div>

        <div className="w-full">
          <p className="truncate text-xs font-bold text-ink sm:text-sm">{booth.brand_name}</p>
          {spotlightEndsAt !== null ? (
            <p className="mt-0.5 truncate font-mono text-[11px] font-semibold text-warning-300 tabular-nums">
              <CountdownText endsAtMs={spotlightEndsAt} /> left
            </p>
          ) : (
            <p className="mt-0.5 truncate text-[11px] text-ink-muted tabular-nums">
              {unlocked ? 'In passport' : `Min ${formatIdr(minSpendIdr)}`}
            </p>
          )}
        </div>
      </button>
    );
  }
);
BoothStampCard.displayName = 'BoothStampCard';

/** Stamp #1 before the visitor joined an open event: the first purchase brings it. */
const FirstPurchaseCard: React.FC = () => (
  <div className="flex flex-col items-center justify-between rounded-2xl border border-line bg-recess/70 p-3 text-center">
    <div className="flex w-full items-center justify-between text-[11px] font-semibold">
      <span className="font-mono text-ink-soft">#01</span>
      <span className="text-ink-dim">Locked</span>
    </div>
    <div className="my-2.5 flex aspect-square w-full max-w-[96px] items-center justify-center rounded-2xl border-2 border-dashed border-line-strong text-ink-muted">
      <Lock className="h-6 w-6" aria-hidden="true" />
    </div>
    <div className="w-full">
      <p className="truncate text-xs font-bold text-ink sm:text-sm">Joined Event</p>
      <p className="mt-0.5 truncate text-[11px] text-ink-muted">First purchase</p>
    </div>
  </div>
);

const CheckInStampCard: React.FC<{ checkInStamp: EventStamp | null }> = ({ checkInStamp }) => (
  <div className="flex flex-col items-center justify-between rounded-2xl border border-accent-400/60 bg-surface bg-gradient-to-b from-accent-950/60 to-recess p-3 text-center">
    <div className="flex w-full items-center justify-between text-[11px] font-semibold">
      <span className="font-mono text-brand-highlight">#01</span>
      <span className="inline-flex items-center gap-0.5 text-success-300">
        <CheckCircle2 className="h-3 w-3" />
        Joined
      </span>
    </div>
    <div className="my-2.5 flex aspect-square w-full max-w-[96px] items-center justify-center rounded-2xl border-2 border-dashed border-accent-400/60 bg-accent-500/20 text-accent-200">
      <div className="text-center">
        <CheckCircle2 className="mx-auto h-8 w-8 text-success-400" />
        <span className="mt-1 block text-[10px] font-extrabold uppercase tracking-wide">
          Joined
        </span>
      </div>
    </div>
    <div className="w-full">
      <p className="truncate text-xs font-bold text-ink sm:text-sm">Joined Event</p>
      <p className="mt-0.5 truncate text-[11px] text-ink-muted tabular-nums">
        {checkInStamp
          ? new Date(checkInStamp.unlocked_at).toLocaleTimeString('id-ID', {
              hour: '2-digit',
              minute: '2-digit',
            })
          : 'Pass Active'}
      </p>
    </div>
  </div>
);