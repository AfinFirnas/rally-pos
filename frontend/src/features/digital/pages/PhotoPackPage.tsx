import React, { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { PackGallery } from '../components/PackGallery';
import { PACKS_PATH } from '../components/PackUnlockedBanner';
import { digitalApi } from '../digitalApi';
import type { PhotoPackDetail } from '../digitalContracts';

/** /collection/packs/:albumId. `?photo=` holds the open photo, so Back closes the lightbox first. */
export const PhotoPackPage: React.FC = () => {
  const { albumId = '' } = useParams<{ albumId: string }>();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [detail, setDetail] = useState<PhotoPackDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let stale = false;
    setError(null);
    digitalApi.openPhotoPack(albumId).then(
      (next) => {
        if (!stale) setDetail(next);
      },
      (err: unknown) => {
        if (!stale) setError(err instanceof Error ? err.message : 'This photo pack could not be opened.');
      }
    );
    return () => {
      stale = true;
    };
  }, [albumId, attempt]);

  const openedHere = (location.state as { fromGallery?: boolean } | null)?.fromGallery === true;

  return (
    <div className="mx-auto max-w-6xl px-4 py-4 sm:py-6">
      {detail && !error ? (
        <PackGallery
          detail={detail}
          openPhotoId={params.get('photo')}
          onOpenPhoto={(photo) => setParams({ photo }, { state: { fromGallery: true } })}
          onTurnPage={(photo) => setParams({ photo }, { replace: true, state: location.state })}
          onClosePhoto={() => {
            if (openedHere) navigate(-1);
            else setParams({}, { replace: true });
          }}
        />
      ) : error ? (
        <div role="alert" className="rounded-2xl border border-line bg-surface px-6 py-12 text-center">
          <p className="text-sm text-ink">{error}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="tm-btn-secondary min-h-[44px] px-5 text-sm">
              Try again
            </button>
            <Link to={PACKS_PATH} className="tm-btn-primary min-h-[44px] px-5 text-sm">
              My Collection
            </Link>
          </div>
        </div>
      ) : (
        <p role="status" className="flex items-center justify-center gap-2 rounded-2xl border border-line bg-surface/95 py-20 text-sm text-ink-muted">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Opening photo pack...
        </p>
      )}
    </div>
  );
};
