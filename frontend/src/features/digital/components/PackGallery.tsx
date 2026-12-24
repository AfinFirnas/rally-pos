import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Download, X } from 'lucide-react';
import type { AlbumPhoto, PhotoPackDetail } from '../digitalContracts';
import { formatBytes, photoCountLabel, zipFilename } from '../photoRules';
import { downloadPhoto, saveBlob, zipPhotos, zipProgressLabel } from '../zipDownload';
import { unlockDate } from './PackGrid';
import { PACKS_PATH } from './PackUnlockedBanner';
import { PhotoLightbox } from './PhotoLightbox';
import { PreviewImage } from './PreviewImage';

/** About one screenful. Browsers wait up to half a second before loading a lazy image. */
const LOAD_AT_ONCE = 9;

interface PackGalleryProps {
  detail: PhotoPackDetail;
  /** The photo shown full screen, or null. */
  openPhotoId: string | null;
  onOpenPhoto: (photoId: string) => void;
  onTurnPage: (photoId: string) => void;
  onClosePhoto: () => void;
}

/** One unlocked pack: every preview, the lightbox, and both downloads. */
export const PackGallery: React.FC<PackGalleryProps> = ({
  detail: { pack, photos },
  openPhotoId,
  onOpenPhoto,
  onTurnPage,
  onClosePhoto,
}) => {
  const [packing, setPacking] = useState<{ packed: number; total: number } | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const zipAbort = useRef<AbortController | null>(null);
  useEffect(() => () => zipAbort.current?.abort(), []);

  const downloadOne = async (photo: AlbumPhoto) => {
    setDownloading(true);
    setError(null);
    try {
      await downloadPhoto(photo.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This photo could not be downloaded.');
      onClosePhoto(); // the message is on the page behind
    } finally {
      setDownloading(false);
    }
  };

  const downloadAll = async () => {
    const abort = new AbortController();
    zipAbort.current = abort;
    setError(null);
    try {
      const zip = await zipPhotos(photos, {
        signal: abort.signal,
        onProgress: (packed, total) => setPacking({ packed, total }),
      });
      saveBlob(zip, zipFilename(pack.brand_name, pack.title));
    } catch (err) {
      if (!abort.signal.aborted) setError(err instanceof Error ? err.message : 'The ZIP could not be built.');
    } finally {
      setPacking(null);
    }
  };

  const openIndex = photos.findIndex((p) => p.id === openPhotoId);

  return (
    <div>
      <Link to={PACKS_PATH} className="inline-flex min-h-[44px] items-center gap-1.5 text-sm font-semibold text-ink-muted hover:text-ink">
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        My Collection
      </Link>

      <header className="rounded-2xl border border-line bg-surface p-4 sm:p-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0 flex-1 basis-64">
            <h1 className="text-xl font-semibold text-ink [overflow-wrap:anywhere] sm:text-2xl">{pack.title}</h1>
            <p className="mt-0.5 text-sm text-ink-muted">
              {pack.brand_name} &middot; Booth {pack.booth_number} &middot; {pack.event_name}
            </p>
            {pack.description && <p className="mt-2 max-w-2xl whitespace-pre-line text-sm text-ink">{pack.description}</p>}
            <p className="mt-2 text-xs tabular-nums text-ink-muted">
              {photoCountLabel(photos.length)} &middot; {formatBytes(pack.total_size_bytes)} full size &middot; unlocked{' '}
              {unlockDate(pack.unlocked_at)}
            </p>
          </div>
          {photos.length > 0 &&
            (packing ? (
              <div className="w-full rounded-xl border border-line bg-recess px-3.5 py-2.5 sm:w-72">
                <div className="flex items-center justify-between gap-2">
                  <p role="status" className="text-xs font-semibold tabular-nums text-ink">
                    {zipProgressLabel(packing.packed, packing.total)}
                  </p>
                  <button
                    type="button"
                    onClick={() => zipAbort.current?.abort()}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                    aria-label="Cancel the ZIP download"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-idle">
                  <div
                    className="h-full rounded-full bg-brand transition-[width]"
                    style={{ width: `${(packing.packed / Math.max(1, packing.total)) * 100}%` }}
                  />
                </div>
              </div>
            ) : (
              <button type="button" onClick={() => void downloadAll()} className="tm-btn-primary min-h-[44px] w-full px-5 text-sm sm:w-auto">
                <Download className="h-4 w-4" aria-hidden="true" />
                Download All (.zip)
              </button>
            ))}
        </div>
        {error && (
          <p role="alert" className="mt-3 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs text-ink">
            {error}
          </p>
        )}
      </header>

      {photos.length === 0 ? (
        <p className="mt-4 rounded-2xl border border-dashed border-line bg-surface/95 py-12 text-center text-sm text-ink-muted">
          {pack.brand_name} has not added photos yet. They show up here as soon as they do.
        </p>
      ) : (
        // Rows of equal height: every tile grows in proportion to its photo's shape.
        <ul className="mt-4 flex flex-wrap gap-1.5 [--row:140px] sm:gap-2 sm:[--row:230px]">
          {photos.map((photo, i) => {
            const shape = photo.width / photo.height;
            return (
              <li key={photo.id} style={{ flexGrow: shape, flexBasis: `calc(var(--row) * ${shape})` }}>
                <button
                  type="button"
                  onClick={() => onOpenPhoto(photo.id)}
                  aria-label={`Open photo ${i + 1} of ${photos.length}`}
                  className="group block w-full overflow-hidden rounded-lg border border-line bg-recess"
                  style={{ aspectRatio: shape }}
                >
                  <PreviewImage
                    photoId={photo.id}
                    src={photo.preview_url}
                    alt=""
                    eager={i < LOAD_AT_ONCE}
                    className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
                  />
                </button>
              </li>
            );
          })}
          {/* Keeps the last row from stretching. */}
          <li aria-hidden="true" className="h-0" style={{ flexGrow: 1000 }} />
        </ul>
      )}

      {openIndex >= 0 && (
        <PhotoLightbox
          photos={photos}
          index={openIndex}
          title={pack.title}
          downloading={downloading}
          onIndexChange={(i) => onTurnPage(photos[i].id)}
          onDownload={(photo) => void downloadOne(photo)}
          onClose={onClosePhoto}
        />
      )}
    </div>
  );
};
