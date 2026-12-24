import React from 'react';
import { Link } from 'react-router-dom';
import { Images } from 'lucide-react';

export const PACKS_PATH = '/collection?tab=packs';

/** Shown on the buyer's receipt when the sale included a photo pack. */
export const PackUnlockedBanner: React.FC<{ titles?: readonly string[] }> = ({ titles = [] }) => (
  <Link
    to={PACKS_PATH}
    className="flex min-h-[52px] items-center gap-3 rounded-xl border border-brand/50 bg-accent-soft px-3.5 py-2.5 text-accent-strong transition hover:border-brand"
  >
    <Images className="h-5 w-5 shrink-0" aria-hidden="true" />
    <span className="min-w-0">
      <span className="block text-sm font-semibold">Digital Pack Unlocked &mdash; Open My Collection &rarr;</span>
      {titles.length > 0 && <span className="block truncate text-xs">{titles.join(', ')}</span>}
    </span>
  </Link>
);
