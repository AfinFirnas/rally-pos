import React from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Stamp } from 'lucide-react';
import { resolveBoothStampImage } from '../../../lib/stampBadge';
import type { EventAlbumEntry } from '../../../pages/profile/profileStats';
import { unlockDate } from './PackGrid';

/** Every stamp the visitor collected, event by event. */
export const StampCollection: React.FC<{ albums: readonly EventAlbumEntry[] }> = ({ albums }) => {
  const collected = albums.filter((album) => album.stamps.length > 0);
  if (collected.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line bg-surface/95 px-6 py-12 text-center">
        <Stamp className="mx-auto h-8 w-8 text-ink-dim" aria-hidden="true" />
        <p className="mt-3 text-sm font-semibold text-ink">No stamps yet</p>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          Your first purchase at an event brings your first stamp. Collect one more at every booth you buy from.
        </p>
        <Link to="/events" className="tm-btn-primary mt-5 min-h-[44px] px-5 text-sm">
          Browse events
        </Link>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {collected.map(({ event, stamps, eventBooths }) => {
        const boothById = new Map(eventBooths.map((booth) => [booth.id, booth]));
        const total = eventBooths.length + 1;
        const ordered = [...stamps].sort((a, b) => Date.parse(a.unlocked_at) - Date.parse(b.unlocked_at));
        return (
          <section key={event.id} className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="truncate text-base font-semibold text-ink">{event.name}</h2>
                <p className="text-xs tabular-nums text-ink-muted">
                  {stamps.length} of {total} stamps{stamps.length >= total && ' · album complete'}
                </p>
              </div>
              <Link to={`/event/${event.id}`} className="tm-btn-secondary min-h-[40px] shrink-0 px-3 text-xs">
                Open event
              </Link>
            </div>
            <ul className="mt-4 grid grid-cols-3 gap-3 sm:grid-cols-5 lg:grid-cols-7">
              {ordered.map((stamp) => {
                const booth = stamp.tenant_event_id ? boothById.get(stamp.tenant_event_id) : undefined;
                const name = booth?.brand_name ?? (stamp.stamp_type === 'checkin' ? 'Joined event' : 'Booth stamp');
                return (
                  <li key={stamp.id} className="min-w-0 text-center">
                    <div className="aspect-square overflow-hidden rounded-2xl border border-line-strong bg-recess">
                      {booth ? (
                        <img
                          src={resolveBoothStampImage(booth.resolved_stamp_image_url, booth.booth_number, booth.brand_name)}
                          alt=""
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <span className="flex h-full w-full items-center justify-center bg-accent-soft text-accent-strong">
                          <CheckCircle2 className="h-8 w-8" aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 truncate text-xs font-semibold text-ink" title={name}>
                      {name}
                    </p>
                    <p className="text-[11px] tabular-nums text-ink-muted">{unlockDate(stamp.unlocked_at)}</p>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
};
