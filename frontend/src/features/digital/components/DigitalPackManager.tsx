import React, { useState } from 'react';
import { Images, Loader2, Plus } from 'lucide-react';
import { digitalApi } from '../digitalApi';
import { ALBUM_TITLE_MAX_LENGTH, type Album } from '../digitalContracts';
import { formatBytes, photoCountLabel } from '../photoRules';
import type { BoothAlbums } from '../useBoothAlbums';
import { AlbumEditor } from './AlbumEditor';
import { PreviewImage } from './PreviewImage';
import { StorageMeter } from './StorageMeter';

interface DigitalPackManagerProps {
  tenantId: string;
  packs: BoothAlbums;
  /** The "new pack" form, also opened from the menu item editor. */
  creating: boolean;
  onCreatingChange: (open: boolean) => void;
}

/** Seller Console: the brand's digital photo packs and how much storage they use. */
export const DigitalPackManager: React.FC<DigitalPackManagerProps> = ({
  tenantId,
  packs,
  creating,
  onCreatingChange,
}) => {
  const { albums, usage, error, reload, applyDetail } = packs;
  const [openAlbumId, setOpenAlbumId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setCreateError(null);
    try {
      const detail = await digitalApi.createAlbum(tenantId, { title: title.trim(), description: '' });
      applyDetail(detail);
      setTitle('');
      onCreatingChange(false);
      setOpenAlbumId(detail.album.id);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Could not create this photo pack.');
    } finally {
      setSaving(false);
    }
  };

  const isEditing = openAlbumId !== null && !creating;

  return (
    <section id="digital-photo-packs" className="scroll-mt-24 rounded-2xl border border-line bg-surface p-4 sm:p-6 lg:col-span-12">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-60 items-start gap-2.5">
          <Images className="mt-1 h-5 w-5 shrink-0 text-ink-muted" aria-hidden="true" />
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-ink">Digital Photo Packs</h2>
            <p className="text-xs text-ink-muted">
              Upload an album, then sell it as a menu item. Buyers get it in My Collection right after they pay. Only
              buyers can see its photos.
            </p>
          </div>
        </div>
        {!creating && (
          <button type="button" onClick={() => onCreatingChange(true)} disabled={!usage} className="tm-btn-primary min-h-[44px] shrink-0 px-4 text-xs">
            <Plus className="h-4 w-4" aria-hidden="true" />
            New Photo Pack
          </button>
        )}
      </div>

      {usage && (
        <div className="mt-4 rounded-xl border border-line bg-recess px-3.5 py-3">
          <StorageMeter
            label="Your booth's photo storage"
            usedBytes={usage.used_bytes}
            limitBytes={usage.quota_bytes}
            note="Shared by all your events. Deleting photos frees space, sometimes after a few minutes; the organizer can give you more."
          />
        </div>
      )}

      {error && (
        <div role="alert" className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3.5 py-2 text-xs text-ink">
          <span>{error}</span>
          <button type="button" onClick={() => void reload()} className="min-h-[36px] font-semibold underline">
            Try again
          </button>
        </div>
      )}

      {creating && (
        <form onSubmit={(e) => void create(e)} className="mt-4 rounded-xl border border-line bg-recess p-3.5">
          <label htmlFor="new-photo-pack-title" className="text-xs font-semibold text-ink-muted">
            Name of the new photo pack
          </label>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <input
              id="new-photo-pack-title"
              type="text"
              autoFocus
              required
              maxLength={ALBUM_TITLE_MAX_LENGTH}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Twilight Shrine: Fox Spirit"
              className="tm-input min-h-[44px] w-full min-w-0 px-3.5 text-sm sm:w-auto sm:flex-1"
            />
            <button type="submit" disabled={saving || !title.trim()} className="tm-btn-primary min-h-[44px] flex-1 px-4 text-sm sm:flex-none">
              {saving ? 'Creating...' : 'Create'}
            </button>
            <button type="button" onClick={() => onCreatingChange(false)} className="tm-btn-ghost min-h-[44px] flex-1 px-4 text-sm sm:flex-none">
              Cancel
            </button>
          </div>
          {createError && (
            <p role="alert" className="mt-2 text-xs text-danger">
              {createError}
            </p>
          )}
        </form>
      )}

      <div className="mt-4">
        {isEditing ? (
          <AlbumEditor
            key={openAlbumId}
            tenantId={tenantId}
            albumId={openAlbumId}
            onBack={() => {
              setOpenAlbumId(null);
              void reload(); // uploads may have finished in the meantime
            }}
            onChanged={applyDetail}
            onDeleted={() => {
              setOpenAlbumId(null);
              void reload();
            }}
          />
        ) : albums === null ? (
          !error && (
            <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-ink-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Loading photo packs...
            </p>
          )
        ) : albums.length === 0 ? (
          !creating && (
            <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-xs text-ink-muted">
              No photo packs yet. Create one, add your photos, then choose it on a menu item.
            </p>
          )
        ) : (
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {albums.map((album) => (
              <li key={album.id}>
                <AlbumCard
                  album={album}
                  onOpen={() => {
                    onCreatingChange(false);
                    setOpenAlbumId(album.id);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
};

export const AlbumCard: React.FC<{ album: Album; onOpen: () => void }> = ({ album, onOpen }) => {
  const onMenu = album.sold_as.length > 0;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 rounded-xl border border-line bg-recess p-2.5 text-left transition hover:border-line-strong"
    >
      <PreviewImage
        photoId={album.cover_photo_id}
        src={album.cover_preview_url}
        alt=""
        className="h-20 w-20 shrink-0 rounded-lg border border-line object-cover"
      />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm font-semibold text-ink">{album.title}</span>
        <span className="mt-0.5 block text-xs tabular-nums text-ink-muted">
          {photoCountLabel(album.photo_count)} &middot; {formatBytes(album.size_bytes)}
          {album.owner_count > 0 && ` · ${album.owner_count} sold`}
        </span>
        <span className={`mt-1 block truncate text-[11px] ${onMenu ? 'text-ink-muted' : 'text-gold-ink'}`}>
          {!onMenu
            ? 'Not on your menu yet'
            : album.photo_count === 0
              ? 'On sale without any photos'
              : `Sold as ${album.sold_as.join(', ')}`}
        </span>
      </span>
    </button>
  );
};
