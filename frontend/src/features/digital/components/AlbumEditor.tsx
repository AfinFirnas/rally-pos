import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowLeft, Loader2, Trash2 } from 'lucide-react';
import { digitalApi } from '../digitalApi';
import {
  ALBUM_DESCRIPTION_MAX_LENGTH,
  ALBUM_TITLE_MAX_LENGTH,
  type AlbumDetail,
} from '../digitalContracts';
import { formatBytes, photoCountLabel } from '../photoRules';
import { uploadQueueFor } from '../uploadQueues';
import { AlbumPhotoGrid } from './AlbumPhotoGrid';
import { PhotoDropzone } from './PhotoDropzone';
import { UploadList } from './UploadList';

interface AlbumEditorProps {
  tenantId: string;
  albumId: string;
  onBack: () => void;
  onChanged: (detail: AlbumDetail) => void;
  onDeleted: () => void;
}

/** One photo pack: its text, uploads, cover, order and deletion. */
export const AlbumEditor: React.FC<AlbumEditorProps> = ({ tenantId, albumId, onBack, onChanged, onDeleted }) => {
  const [detail, setDetail] = useState<AlbumDetail | null>(null);
  const [draft, setDraft] = useState<{ title: string; description: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [optimize, setOptimize] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const queue = uploadQueueFor(tenantId, albumId);
  const uploads = useSyncExternalStore(queue.subscribe, queue.getSnapshot);

  const apply = useCallback(
    (next: AlbumDetail) => {
      setDetail(next);
      onChanged(next);
    },
    [onChanged]
  );

  /** Runs one change; the album it returns becomes the new state. */
  const run = useCallback(
    async (change: () => Promise<AlbumDetail>) => {
      setBusy(true);
      setError(null);
      try {
        apply(await change());
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : 'That did not work. Please try again.');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [apply]
  );

  useEffect(() => {
    void run(() => digitalApi.getAlbum(tenantId, albumId));
  }, [run, tenantId, albumId]);

  // Every finished upload brings the album's newest state along. What the queue
  // already held when this screen opened is older than the fetch above.
  const seenUpload = useRef(uploads.detail);
  useEffect(() => {
    if (!uploads.detail || uploads.detail === seenUpload.current) return;
    seenUpload.current = uploads.detail;
    apply(uploads.detail);
  }, [uploads.detail, apply]);

  const backButton = (
    <button type="button" onClick={onBack} className="inline-flex min-h-[40px] items-center gap-1.5 text-xs font-semibold text-ink-muted hover:text-ink">
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      All photo packs
    </button>
  );
  const errorBox = error && (
    <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs text-ink">
      {error}
    </p>
  );

  if (!detail) {
    return (
      <div className="space-y-3">
        {backButton}
        {errorBox || (
          <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-ink-muted">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Opening photo pack...
          </p>
        )}
      </div>
    );
  }

  const { album, photos, usage } = detail;
  const fields = draft ?? { title: album.title, description: album.description };
  const dirty = fields.title.trim() !== album.title || fields.description.trim() !== album.description;
  const running = uploads.items.filter((i) => i.status !== 'done' && i.status !== 'failed').length;

  const deleteAlbum = async () => {
    setBusy(true);
    setError(null);
    try {
      await digitalApi.deleteAlbum(tenantId, albumId);
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This photo pack could not be deleted.');
      setConfirmDelete(false);
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {backButton}
        {confirmDelete ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-ink">Delete this pack and its {photoCountLabel(photos.length)}?</span>
            <button type="button" disabled={busy} onClick={() => void deleteAlbum()} className="tm-btn-danger-solid min-h-[40px] px-3 text-xs">
              Delete pack
            </button>
            <button type="button" onClick={() => setConfirmDelete(false)} className="tm-btn-ghost min-h-[40px] px-3 text-xs">
              Keep
            </button>
          </div>
        ) : (
          <button type="button" disabled={busy || running > 0} onClick={() => setConfirmDelete(true)} className="tm-btn-danger min-h-[40px] px-3 text-xs">
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Delete pack
          </button>
        )}
      </div>

      {errorBox}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(() =>
            digitalApi.updateAlbum(tenantId, albumId, {
              title: fields.title.trim(),
              description: fields.description.trim(),
            })
          ).then((saved) => {
            if (saved) setDraft(null);
          });
        }}
        className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] sm:items-end"
      >
        <label className="block text-xs font-semibold text-ink-muted">
          Title
          <input
            type="text"
            required
            maxLength={ALBUM_TITLE_MAX_LENGTH}
            value={fields.title}
            onChange={(e) => setDraft({ ...fields, title: e.target.value })}
            className="tm-input mt-1.5 min-h-[44px] w-full px-3.5 text-sm font-normal"
          />
        </label>
        <label className="block text-xs font-semibold text-ink-muted">
          Description (buyers see it in My Collection)
          <input
            type="text"
            maxLength={ALBUM_DESCRIPTION_MAX_LENGTH}
            value={fields.description}
            onChange={(e) => setDraft({ ...fields, description: e.target.value })}
            placeholder="Series, character, photographer credit..."
            className="tm-input mt-1.5 min-h-[44px] w-full px-3.5 text-sm font-normal"
          />
        </label>
        <button type="submit" disabled={busy || !dirty || !fields.title.trim()} className="tm-btn-primary min-h-[44px] px-4 text-sm">
          Save
        </button>
      </form>

      <PhotoDropzone
        usage={usage}
        photoCount={photos.length + running}
        optimize={optimize}
        onOptimizeChange={setOptimize}
        onFiles={(files) => queue.add(files, { optimize, usage, photoCount: photos.length })}
      />
      <UploadList
        items={uploads.items}
        onRetry={(key) => queue.retry(key)}
        onRemove={(key) => queue.remove(key)}
        onClearFinished={() => queue.clearFinished()}
      />

      {photos.length === 0 ? (
        <p className="rounded-xl border border-dashed border-line py-8 text-center text-xs text-ink-muted">
          No photos yet. Buyers of this pack get every photo you add here, also later ones.
        </p>
      ) : (
        <>
          <p className="text-xs tabular-nums text-ink-muted">
            {photoCountLabel(photos.length)} &middot; {formatBytes(album.size_bytes)}. Drag photos or use the arrows to
            change their order.
          </p>
          <AlbumPhotoGrid
            photos={photos}
            coverPhotoId={album.cover_photo_id}
            ownerCount={album.owner_count}
            busy={busy}
            onReorder={(photoIds) => {
              // Show the new order at once; the server's answer confirms it.
              const byId = new Map(photos.map((p) => [p.id, p]));
              setDetail({ ...detail, photos: photoIds.flatMap((id) => byId.get(id) ?? []) });
              void run(() => digitalApi.reorderPhotos(tenantId, albumId, photoIds)).then((saved) => {
                if (!saved) setDetail(detail);
              });
            }}
            onCover={(photoId) => void run(() => digitalApi.updateAlbum(tenantId, albumId, { cover_photo_id: photoId }))}
            onDelete={(photoId) =>
              void run(async () => {
                await digitalApi.deletePhoto(tenantId, albumId, photoId);
                return digitalApi.getAlbum(tenantId, albumId);
              })
            }
          />
        </>
      )}
    </div>
  );
};
