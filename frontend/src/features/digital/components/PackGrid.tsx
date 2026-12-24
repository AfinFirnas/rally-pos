import React from 'react';
import { Link } from 'react-router-dom';
import { Images } from 'lucide-react';
import type { PhotoPack } from '../digitalContracts';
import { photoCountLabel } from '../photoRules';
import { PreviewImage } from './PreviewImage';

export const unlockDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** The covers on screen first; the rest load when scrolled to. */
const LOAD_AT_ONCE = 6;

export const PackGrid: React.FC<{ packs: readonly PhotoPack[] }> = ({ packs }) => {
  if (packs.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-line bg-surface/95 px-6 py-12 text-center">
        <Images className="mx-auto h-8 w-8 text-ink-dim" aria-hidden="true" />
        <p className="mt-3 text-sm font-semibold text-ink">No photo packs yet</p>
        <p className="mx-auto mt-1 max-w-sm text-xs text-ink-muted">
          Some cosplayer booths sell digital photo packs. Buy one at the booth and it appears here right away, for good.
        </p>
        <Link to="/events" className="tm-btn-primary mt-5 min-h-[44px] px-5 text-sm">
          Browse events
        </Link>
      </div>
    );
  }
  return (
    <ul className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3 lg:grid-cols-4">
      {packs.map((pack, i) => (
        <li key={pack.album_id}>
          <Link
            to={`/collection/packs/${pack.album_id}`}
            className="group flex h-full flex-col overflow-hidden rounded-2xl border border-line bg-surface transition hover:border-line-strong"
          >
            <span className="relative block aspect-[4/5] overflow-hidden bg-recess">
              <PreviewImage
                photoId={pack.cover_photo_id}
                src={pack.cover_preview_url}
                alt=""
                eager={i < LOAD_AT_ONCE}
                className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
              />
              <span className="absolute bottom-2 left-2 rounded-md bg-black/60 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-white">
                {photoCountLabel(pack.photo_count)}
              </span>
            </span>
            <span className="flex flex-1 flex-col p-3">
              <span className="line-clamp-2 text-sm font-semibold leading-snug text-ink">{pack.title}</span>
              <span className="mt-0.5 truncate text-xs text-ink-muted">{pack.brand_name}</span>
              <span className="mt-auto pt-2">
                <span className="inline-block max-w-full truncate rounded-md border border-line bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink-muted">
                  {pack.event_name}
                </span>
                <span className="mt-1 block text-[11px] tabular-nums text-ink-muted">Unlocked {unlockDate(pack.unlocked_at)}</span>
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
};
