import React, { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Images, Loader2, Stamp } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { computeGlobalProfileStats } from '../../../pages/profile/profileStats';
import { PackGrid } from '../components/PackGrid';
import { StampCollection } from '../components/StampCollection';
import { digitalApi } from '../digitalApi';
import type { PhotoPack } from '../digitalContracts';
import { unlocksPack } from '../packUnlocks';

export type CollectionTab = 'packs' | 'stamps';

/** The tab in the URL wins; otherwise Photo Packs, unless there are only stamps to show. */
export function chooseCollectionTab(param: string | null, packCount: number | null, stampCount: number): CollectionTab {
  if (param === 'packs' || param === 'stamps') return param;
  return packCount === 0 && stampCount > 0 ? 'stamps' : 'packs';
}

/** /collection: everything a visitor keeps, across all events. */
export const MyCollectionPage: React.FC = () => {
  const { currentUser, dataset, userParticipants, userBooths } = useApp();
  const [params, setParams] = useSearchParams();
  const [packs, setPacks] = useState<readonly PhotoPack[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const albums = useMemo(
    () => computeGlobalProfileStats(currentUser, dataset, userParticipants, userBooths).eventAlbums,
    [currentUser, dataset, userParticipants, userBooths]
  );
  const stampCount = albums.reduce((sum, album) => sum + album.stamps.length, 0);

  // A pack bought or voided while this page is open changes the list.
  const purchases = useMemo(() => {
    const mine = new Set(userParticipants.map((p) => p.id));
    return dataset.transactions
      .filter((tx) => tx.participant_id !== null && mine.has(tx.participant_id) && unlocksPack(tx))
      .map((tx) => tx.id)
      .join();
  }, [dataset.transactions, userParticipants]);

  const userId = currentUser?.id;
  useEffect(() => {
    if (!userId) return;
    let stale = false;
    digitalApi.getMyPhotoPacks().then(
      (list) => {
        if (stale) return;
        setPacks(list);
        setError(null);
      },
      (err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : 'Your photo packs could not be loaded.');
      }
    );
    return () => {
      stale = true;
    };
  }, [userId, purchases, attempt]);

  return (
    <CollectionView
      tab={chooseCollectionTab(params.get('tab'), packs?.length ?? null, stampCount)}
      onTabChange={(tab) => setParams({ tab }, { replace: true })}
      packs={packs}
      error={error}
      onRetry={() => setAttempt((n) => n + 1)}
      albums={albums}
      stampCount={stampCount}
    />
  );
};

interface CollectionViewProps {
  tab: CollectionTab;
  onTabChange: (tab: CollectionTab) => void;
  /** null while loading. */
  packs: readonly PhotoPack[] | null;
  error: string | null;
  onRetry: () => void;
  albums: React.ComponentProps<typeof StampCollection>['albums'];
  stampCount: number;
}

export const CollectionView: React.FC<CollectionViewProps> = ({
  tab,
  onTabChange,
  packs,
  error,
  onRetry,
  albums,
  stampCount,
}) => {
  const tabs = [
    { id: 'packs', label: 'Photo Packs', icon: Images, count: packs?.length ?? null },
    { id: 'stamps', label: 'Stamps', icon: Stamp, count: stampCount },
  ] as const;
  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:py-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="sky-glass min-w-0 px-4 py-3">
          <h1 className="text-2xl font-semibold text-ink">My Collection</h1>
          <p className="mt-0.5 text-sm text-ink-muted">Your photo packs and stamps from every event.</p>
        </div>

        <div role="tablist" aria-label="My Collection" className="tm-seg w-full sm:w-auto">
          {tabs.map(({ id, label, icon: Icon, count }) => (
            <button
              key={id}
              type="button"
              role="tab"
              id={`collection-tab-${id}`}
              aria-selected={tab === id}
              aria-controls="collection-panel"
              onClick={() => onTabChange(id)}
              className={`tm-seg-btn min-h-[40px] flex-1 px-4 sm:flex-none ${tab === id ? 'tm-seg-btn-active' : ''}`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              {label}
              {count !== null && <span className="tabular-nums opacity-70">{count}</span>}
            </button>
          ))}
        </div>
      </div>

      <div id="collection-panel" role="tabpanel" aria-labelledby={`collection-tab-${tab}`} className="mt-4">
        {tab === 'stamps' ? (
          <StampCollection albums={albums} />
        ) : error && !packs ? (
          <div role="alert" className="rounded-2xl border border-line bg-surface px-6 py-10 text-center">
            <p className="text-sm text-ink">{error}</p>
            <button type="button" onClick={onRetry} className="tm-btn-secondary mt-4 min-h-[44px] px-5 text-sm">
              Try again
            </button>
          </div>
        ) : packs ? (
          <PackGrid packs={packs} />
        ) : (
          <p role="status" className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface/95 py-16 text-sm text-ink-muted">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Loading your photo packs...
          </p>
        )}
      </div>
    </div>
  );
};
