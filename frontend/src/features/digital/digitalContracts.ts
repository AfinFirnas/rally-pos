/**
 * Request / response contracts of the photo pack API (backend/app/digital),
 * plus the limits and messages Demo Mode shares with the backend.
 */
import type { ItemType, PhotoMimeType } from '../../types/types';

export const BYTES_PER_MB = 1_000_000;

/** Demo Mode limits; the backend sends its own (config.py defaults). */
export const DEMO_LIMITS = {
  maxPhotoMb: 50,
  maxPhotosPerAlbum: 60,
  defaultQuotaMb: 1000,
  maxStorageBytes: 9_500_000_000,
} as const;

export const ALBUM_TITLE_MAX_LENGTH = 100;
export const ALBUM_DESCRIPTION_MAX_LENGTH = 1000;
export const MAX_QUOTA_MB = 1_000_000;

export const ITEM_TYPES: ReadonlyArray<{ value: ItemType; label: string; short: string | null }> = [
  { value: 'physical', label: 'Physical', short: null },
  { value: 'digital', label: 'Digital Photo Pack', short: 'Photo Pack' },
  { value: 'bundle', label: 'Physical + Digital Bundle', short: 'Bundle' },
];

/** Tag on menu rows and POS tiles; null for plain merch. */
export function itemTypeTag(type: ItemType | undefined): string | null {
  return ITEM_TYPES.find((t) => t.value === type)?.short ?? null;
}

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------
export interface StorageUsage {
  used_bytes: number;
  quota_bytes: number;
  max_photo_bytes: number;
  max_photos_per_album: number;
}

export interface Album {
  id: string;
  title: string;
  description: string;
  /** The chosen cover, else the first photo. */
  cover_photo_id: string | null;
  cover_preview_url: string | null;
  photo_count: number;
  size_bytes: number;
  /** Buyers who own the pack right now. */
  owner_count: number;
  /** Names of the menu items that sell it. */
  sold_as: string[];
  created_at: string;
  updated_at: string;
}

export interface AlbumPhoto {
  id: string;
  filename: string;
  mime_type: PhotoMimeType;
  width: number;
  height: number;
  /** Full-size file. */
  size_bytes: number;
  preview_url: string;
}

export interface AlbumsResponse {
  usage: StorageUsage;
  albums: Album[];
}

export interface AlbumDetail {
  usage: StorageUsage;
  album: Album;
  photos: AlbumPhoto[];
}

export interface AlbumFields {
  title: string;
  description: string;
}

export interface UpdateAlbumRequest extends Partial<AlbumFields> {
  cover_photo_id?: string;
}

export interface CreatePhotoRequest {
  filename: string;
  mime_type: PhotoMimeType;
  master_size_bytes: number;
  preview_size_bytes: number;
  width: number;
  height: number;
}

export interface SignedUpload {
  url: string;
  headers: Record<string, string>;
}

export interface PhotoUploadIntent {
  photo_id: string;
  master_upload: SignedUpload;
  preview_upload: SignedUpload;
}

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------
export interface UnlockedAlbum {
  album_id: string;
  title: string;
}

export interface PhotoPack {
  album_id: string;
  title: string;
  description: string;
  brand_name: string;
  booth_id: string;
  booth_number: string;
  event_id: string;
  event_name: string;
  photo_count: number;
  total_size_bytes: number;
  unlocked_at: string;
  cover_photo_id: string | null;
  cover_preview_url: string | null;
}

export interface PhotoPackDetail {
  pack: PhotoPack;
  photos: AlbumPhoto[];
}

export interface PhotoLink {
  url: string;
  filename: string;
}

// ---------------------------------------------------------------------------
// Organizer
// ---------------------------------------------------------------------------
export interface BrandStorage {
  tenant_id: string;
  brand_name: string;
  owner_username: string;
  active_booth_numbers: string[];
  album_count: number;
  photo_count: number;
  used_bytes: number;
  /** null = the server default. */
  storage_quota_mb: number | null;
  quota_bytes: number;
}

export interface StorageOverview {
  used_bytes: number;
  max_bytes: number;
  default_quota_mb: number;
  brands: BrandStorage[];
}

export interface StorageQuotaResponse {
  tenant_id: string;
  storage_quota_mb: number | null;
  quota_bytes: number;
}

// ---------------------------------------------------------------------------
// Messages (same wording as the backend)
// ---------------------------------------------------------------------------
export const ITEM_NEEDS_ALBUM_MESSAGE = 'Choose the photo pack this item unlocks.';
export const ALBUM_NOT_FOUND_MESSAGE = 'Photo pack not found.';
export const PHOTO_NOT_FOUND_MESSAGE = 'Photo not found.';
export const NOT_OWN_BOOTH_MESSAGE = "Only the booth's owner can manage its photo packs.";
export const NOT_IN_COLLECTION_MESSAGE = 'This photo pack is not in your collection.';
export const REORDER_MISMATCH_MESSAGE = 'This album changed in the meantime. Refresh and reorder again.';
export const ALBUM_CLAIM_PENDING_MESSAGE =
  'A buyer can still claim this photo pack with a Claim QR. Try again in a few minutes.';
export const GLOBAL_FULL_MESSAGE =
  'RallyPOS photo storage is full right now, so no new photos can be uploaded. Ask the event organizer.';
export const OFFLINE_MESSAGE = 'No connection to RallyPOS. Check your internet and try again.';

const formatMb = (bytes: number) =>
  `${(bytes / BYTES_PER_MB).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;

export const photoTooLargeMessage = (maxMb: number) => `Photos can be up to ${maxMb} MB each.`;
export const albumFullMessage = (maxPhotos: number) => `An album can hold up to ${maxPhotos} photos.`;
export const boothFullMessage = (leftBytes: number, quotaBytes: number) =>
  `This photo does not fit in your booth's storage: ${formatMb(Math.max(0, leftBytes))} left of ${formatMb(
    quotaBytes
  )}. Delete photos you no longer sell, or ask the organizer for more space.`;
export const albumOnMenuMessage = (itemName: string) =>
  `"${itemName}" still sells this photo pack. Change or delete that menu item first.`;
export const photoOwnedMessage = (owners: number) =>
  `${owners === 1 ? '1 buyer owns' : `${owners} buyers own`} this photo pack, so its photos cannot be deleted.`;
export const albumOwnedMessage = (owners: number) =>
  `${owners === 1 ? '1 buyer owns' : `${owners} buyers own`} this photo pack, so it cannot be deleted. You can still stop selling it.`;
