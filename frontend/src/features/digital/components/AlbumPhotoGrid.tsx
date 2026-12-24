import React, { useState } from 'react';
import { ChevronLeft, ChevronRight, Star, Trash2 } from 'lucide-react';
import type { AlbumPhoto } from '../digitalContracts';
import { formatBytes, moveItem } from '../photoRules';
import { PreviewImage } from './PreviewImage';

interface AlbumPhotoGridProps {
  photos: readonly AlbumPhoto[];
  coverPhotoId: string | null;
  ownerCount: number;
  busy: boolean;
  onReorder: (photoIds: string[]) => void;
  onCover: (photoId: string) => void;
  onDelete: (photoId: string) => void;
}

const toolButton =
  'flex h-9 min-w-0 flex-1 items-center justify-center text-ink-muted transition hover:bg-raised hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent';

/** Seller's photos: drag (or use the arrows) to reorder, pick the cover, delete. */
export const AlbumPhotoGrid: React.FC<AlbumPhotoGridProps> = ({
  photos,
  coverPhotoId,
  ownerCount,
  busy,
  onReorder,
  onCover,
  onDelete,
}) => {
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const move = (from: number, to: number) => {
    if (from !== to) onReorder(moveItem(photos, from, to).map((p) => p.id));
  };

  return (
    <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {photos.map((photo, index) => {
        const isCover = photo.id === coverPhotoId;
        return (
          <li
            key={photo.id}
            draggable={!busy}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move';
              // Firefox starts no drag without data.
              e.dataTransfer.setData('text/plain', photo.filename);
              setDragFrom(index);
            }}
            onDragEnd={() => {
              setDragFrom(null);
              setDragOver(null);
            }}
            onDragOver={(e) => {
              if (dragFrom === null) return;
              e.preventDefault();
              if (dragOver !== index) setDragOver(index);
            }}
            onDrop={(e) => {
              if (dragFrom === null) return;
              e.preventDefault();
              move(dragFrom, index);
            }}
            className={`overflow-hidden rounded-xl border bg-recess transition ${
              dragFrom !== null && dragOver === index && dragFrom !== index
                ? 'border-brand ring-2 ring-brand/40'
                : isCover
                  ? 'border-gold/60'
                  : 'border-line'
            } ${dragFrom === index ? 'opacity-50' : ''} ${busy ? '' : 'cursor-grab active:cursor-grabbing'}`}
          >
            <div className="relative aspect-square">
              <PreviewImage photoId={photo.id} src={photo.preview_url} alt={photo.filename} className="h-full w-full object-cover" />
              <span className="absolute left-1.5 top-1.5 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white">
                {index + 1}
              </span>
              {isCover && (
                <span className="absolute right-1.5 top-1.5 rounded-md bg-gold px-1.5 py-0.5 text-[10px] font-semibold text-on-gold">
                  Cover
                </span>
              )}
            </div>
            {confirmDeleteId === photo.id ? (
              <div className="space-y-2 p-2.5">
                <p className="text-[11px] text-ink">
                  Delete this photo?
                  {ownerCount > 0 && ` ${ownerCount === 1 ? '1 buyer' : `${ownerCount} buyers`} will lose it too.`}
                </p>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setConfirmDeleteId(null);
                      onDelete(photo.id);
                    }}
                    className="tm-btn-danger-solid min-h-[36px] flex-1 px-2 text-xs"
                  >
                    Delete
                  </button>
                  <button type="button" onClick={() => setConfirmDeleteId(null)} className="tm-btn-ghost min-h-[36px] flex-1 px-2 text-xs">
                    Keep
                  </button>
                </div>
              </div>
            ) : (
              <>
                <p className="truncate px-2.5 pt-1.5 text-[11px] font-medium text-ink" title={photo.filename}>
                  {photo.filename}
                </p>
                <p className="px-2.5 pb-1 text-[10px] tabular-nums text-ink-muted">
                  {photo.width}&times;{photo.height} &middot; {formatBytes(photo.size_bytes)}
                </p>
                <div className="flex divide-x divide-line border-t border-line">
                  <button type="button" disabled={busy || index === 0} onClick={() => move(index, index - 1)} className={toolButton} aria-label={`Move ${photo.filename} earlier`}>
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <button type="button" disabled={busy || isCover} onClick={() => onCover(photo.id)} className={toolButton} aria-label={isCover ? `${photo.filename} is the cover` : `Use ${photo.filename} as cover`} title="Use as cover">
                    <Star className={`h-4 w-4 ${isCover ? 'fill-current text-gold-ink' : ''}`} />
                  </button>
                  <button type="button" disabled={busy} onClick={() => setConfirmDeleteId(photo.id)} className={`${toolButton} hover:text-danger`} aria-label={`Delete ${photo.filename}`}>
                    <Trash2 className="h-4 w-4" />
                  </button>
                  <button type="button" disabled={busy || index === photos.length - 1} onClick={() => move(index, index + 1)} className={toolButton} aria-label={`Move ${photo.filename} later`}>
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
};
