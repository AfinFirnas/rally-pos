import React from 'react';
import type { ItemType } from '../../../types/types';
import { ITEM_TYPES, type Album } from '../digitalContracts';
import { photoCountLabel } from '../photoRules';

export interface ItemTypeDraft {
  item_type: ItemType;
  digital_album_id: string | null;
}

export const PHYSICAL_ITEM: ItemTypeDraft = { item_type: 'physical', digital_album_id: null };

interface ItemTypeFieldsProps {
  value: ItemTypeDraft;
  onChange: (next: ItemTypeDraft) => void;
  /** null while loading or unavailable. */
  albums: readonly Album[] | null;
  disabled?: boolean;
  /** Prefix for the accessible names: "New item" / "Edit item". */
  label: string;
  onCreateAlbum: () => void;
  /** Phones: how many columns of the item form the type takes. */
  typeClassName?: string;
}

/**
 * Menu item editor: what the buyer gets, and which photo pack it unlocks.
 * On phones the fields are cells of the item form's grid; from sm up a line of their own.
 */
export const ItemTypeFields: React.FC<ItemTypeFieldsProps> = ({
  value,
  onChange,
  albums,
  disabled,
  label,
  onCreateAlbum,
  typeClassName = '',
}) => {
  const selectClass =
    'tm-input min-h-[44px] w-full min-w-0 rounded-lg px-2.5 py-1.5 text-xs sm:min-h-[36px] sm:w-auto sm:flex-1';
  const needsAlbum = value.item_type !== 'physical';
  return (
    <div className="contents sm:flex sm:w-full sm:flex-wrap sm:items-center sm:gap-2">
      <select
        aria-label={`${label} type`}
        value={value.item_type}
        disabled={disabled}
        onChange={(e) => {
          const item_type = e.target.value as ItemType;
          onChange({
            item_type,
            digital_album_id:
              item_type === 'physical' ? null : value.digital_album_id ?? (albums?.length === 1 ? albums[0].id : null),
          });
        }}
        className={`${selectClass} ${typeClassName}`}
      >
        {ITEM_TYPES.map((type) => (
          <option key={type.value} value={type.value}>
            {type.label}
          </option>
        ))}
      </select>
      {needsAlbum &&
        (albums && albums.length === 0 ? (
          <button type="button" onClick={onCreateAlbum} className="tm-btn-ghost col-span-2 min-h-[44px] w-full px-3 text-xs sm:min-h-[36px] sm:w-auto sm:flex-1">
            Create a photo pack first
          </button>
        ) : (
          <select
            aria-label={`${label} photo pack`}
            value={value.digital_album_id ?? ''}
            disabled={disabled || !albums}
            onChange={(e) => onChange({ ...value, digital_album_id: e.target.value || null })}
            className={`${selectClass} col-span-2`}
          >
            <option value="">{albums ? 'Unlocks which photo pack?' : 'Loading photo packs...'}</option>
            {albums?.map((album) => (
              <option key={album.id} value={album.id}>
                {album.title} ({photoCountLabel(album.photo_count)})
              </option>
            ))}
          </select>
        ))}
    </div>
  );
};
