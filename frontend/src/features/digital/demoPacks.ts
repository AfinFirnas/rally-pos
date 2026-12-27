/**
 * Demo Mode mirror of backend/app/digital: albums, uploads, quotas and My
 * Collection against the local dataset. Pure functions; the files themselves
 * live in demoPhotoFiles.ts, so callers pass in how to turn a photo into a link.
 */
import { dataUrlByteLength } from '../../lib/squareImage';
import { ApiHttpError } from '../../services/api/http';
import { createUuid, hydrateUser } from '../../services/api/localStore';
import type { DemoSeedDataset, DigitalAlbum, DigitalAlbumPhoto, ItemType, TenantItem } from '../../types/types';
import { isOrganizer } from '../identity/roles';
import { requireOwnBrand } from '../sales/demoBrands';
import {
  ALBUM_CLAIM_PENDING_MESSAGE,
  ALBUM_NOT_FOUND_MESSAGE,
  albumFullMessage,
  albumOnMenuMessage,
  albumOwnedMessage,
  photoOwnedMessage,
  boothFullMessage,
  BYTES_PER_MB,
  DEMO_LIMITS,
  GLOBAL_FULL_MESSAGE,
  ITEM_NEEDS_ALBUM_MESSAGE,
  NOT_IN_COLLECTION_MESSAGE,
  PHOTO_NOT_FOUND_MESSAGE,
  photoTooLargeMessage,
  REORDER_MISMATCH_MESSAGE,
  type Album,
  type AlbumDetail,
  type AlbumFields,
  type AlbumPhoto,
  type AlbumsResponse,
  type CreatePhotoRequest,
  type PhotoPack,
  type PhotoPackDetail,
  type StorageOverview,
  type StorageQuotaResponse,
  type StorageUsage,
  type UpdateAlbumRequest,
} from './digitalContracts';
import { withExtension } from './photoRules';

export type PreviewUrl = (photoId: string) => string;
type Change<T> = { next: DemoSeedDataset; result: T };

const bytesOf = (photos: readonly DigitalAlbumPhoto[]) =>
  photos.reduce((sum, p) => sum + p.master_size_bytes + p.preview_size_bytes, 0);

const albumPhotos = (ds: DemoSeedDataset, albumId: string) =>
  ds.digital_album_photos
    .filter((p) => p.album_id === albumId && p.uploaded_at !== null)
    .sort((a, b) => a.sort_order - b.sort_order);

function brandPhotos(ds: DemoSeedDataset, tenantId: string): DigitalAlbumPhoto[] {
  const albumIds = new Set(ds.digital_albums.filter((a) => a.tenant_id === tenantId).map((a) => a.id));
  return ds.digital_album_photos.filter((p) => albumIds.has(p.album_id));
}

const quotaOverride = (ds: DemoSeedDataset, tenantId: string): number | null =>
  ds.brand_storage_quotas.find((q) => q.tenant_id === tenantId)?.storage_quota_mb ?? null;

const quotaBytes = (ds: DemoSeedDataset, tenantId: string) =>
  (quotaOverride(ds, tenantId) ?? DEMO_LIMITS.defaultQuotaMb) * BYTES_PER_MB;

/** The caller's own brand. Organizers cannot open a cosplayer's photos either. */
const ownBrandId = (ds: DemoSeedDataset, tenantId: string, userId: string): string =>
  requireOwnBrand(ds, tenantId, userId).id;

function brandAlbum(ds: DemoSeedDataset, tenantId: string, albumId: string): DigitalAlbum {
  const album = ds.digital_albums.find((a) => a.id === albumId && a.tenant_id === tenantId);
  if (!album) throw new ApiHttpError(ALBUM_NOT_FOUND_MESSAGE, 404);
  return album;
}

function albumPhoto(ds: DemoSeedDataset, albumId: string, photoId: string): DigitalAlbumPhoto {
  const photo = ds.digital_album_photos.find((p) => p.id === photoId && p.album_id === albumId);
  if (!photo) throw new ApiHttpError(PHOTO_NOT_FOUND_MESSAGE, 404);
  return photo;
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------
function usageView(ds: DemoSeedDataset, tenantId: string): StorageUsage {
  return {
    used_bytes: bytesOf(brandPhotos(ds, tenantId)),
    quota_bytes: quotaBytes(ds, tenantId),
    max_photo_bytes: DEMO_LIMITS.maxPhotoMb * BYTES_PER_MB,
    max_photos_per_album: DEMO_LIMITS.maxPhotosPerAlbum,
  };
}

function albumView(ds: DemoSeedDataset, album: DigitalAlbum, previewUrl: PreviewUrl): Album {
  const photos = albumPhotos(ds, album.id);
  const cover = photos.find((p) => p.id === album.cover_photo_id) ?? photos[0];
  const owners = new Set(
    ds.digital_entitlements.filter((e) => e.album_id === album.id && !e.revoked_at).map((e) => e.user_id)
  );
  return {
    id: album.id,
    title: album.title,
    description: album.description,
    cover_photo_id: cover?.id ?? null,
    cover_preview_url: cover ? previewUrl(cover.id) : null,
    photo_count: photos.length,
    size_bytes: bytesOf(ds.digital_album_photos.filter((p) => p.album_id === album.id)),
    owner_count: owners.size,
    sold_as: ds.tenant_items
      .filter((i) => i.digital_album_id === album.id)
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((i) => i.item_name),
    created_at: album.created_at,
    updated_at: album.updated_at,
  };
}

const photoView = (photo: DigitalAlbumPhoto, previewUrl: PreviewUrl): AlbumPhoto => ({
  id: photo.id,
  filename: photo.filename,
  mime_type: photo.mime_type,
  width: photo.width,
  height: photo.height,
  size_bytes: photo.master_size_bytes,
  preview_url: previewUrl(photo.id),
});

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------
export function demoListAlbums(
  ds: DemoSeedDataset,
  tenantId: string,
  userId: string,
  previewUrl: PreviewUrl
): AlbumsResponse {
  ownBrandId(ds, tenantId, userId);
  return {
    usage: usageView(ds, tenantId),
    albums: ds.digital_albums
      .filter((a) => a.tenant_id === tenantId)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .map((a) => albumView(ds, a, previewUrl)),
  };
}

export function demoAlbumDetail(
  ds: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  userId: string,
  previewUrl: PreviewUrl
): AlbumDetail {
  ownBrandId(ds, tenantId, userId);
  return {
    usage: usageView(ds, tenantId),
    album: albumView(ds, brandAlbum(ds, tenantId, albumId), previewUrl),
    photos: albumPhotos(ds, albumId).map((p) => photoView(p, previewUrl)),
  };
}

function cleanTitle(title: string): string {
  const clean = title.trim().replace(/\s+/g, ' ');
  if (!clean) throw new ApiHttpError('Give the photo pack a title.', 422);
  return clean;
}

export function demoCreateAlbum(
  prev: DemoSeedDataset,
  tenantId: string,
  fields: AlbumFields,
  userId: string
): Change<string> {
  const now = new Date().toISOString();
  const album: DigitalAlbum = {
    id: createUuid(),
    tenant_id: ownBrandId(prev, tenantId, userId),
    title: cleanTitle(fields.title),
    description: fields.description.trim(),
    cover_photo_id: null,
    created_at: now,
    updated_at: now,
  };
  return { next: { ...prev, digital_albums: [...prev.digital_albums, album] }, result: album.id };
}

export function demoUpdateAlbum(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  change: UpdateAlbumRequest,
  userId: string
): Change<string> {
  const album = brandAlbum(prev, ownBrandId(prev, tenantId, userId), albumId);
  if (change.cover_photo_id && albumPhoto(prev, albumId, change.cover_photo_id).uploaded_at === null) {
    throw new ApiHttpError(PHOTO_NOT_FOUND_MESSAGE, 404);
  }
  const updated: DigitalAlbum = {
    ...album,
    title: change.title === undefined ? album.title : cleanTitle(change.title),
    description: change.description === undefined ? album.description : change.description.trim(),
    cover_photo_id: change.cover_photo_id ?? album.cover_photo_id,
    updated_at: new Date().toISOString(),
  };
  return {
    next: { ...prev, digital_albums: prev.digital_albums.map((a) => (a.id === albumId ? updated : a)) },
    result: albumId,
  };
}

/** Returns the ids of the photos whose files must go too. */
/** A walk-up sale of this pack can still be claimed with its QR. */
function hasOpenClaim(prev: DemoSeedDataset, albumId: string): boolean {
  return prev.transactions.some(
    (tx) =>
      tx.participant_id === null &&
      tx.status === 'completed' &&
      Date.parse(tx.claim_expires_at ?? '') > Date.now() &&
      tx.items.some((line) => line.digital_album_id === albumId)
  );
}

export function demoDeleteAlbum(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  userId: string
): Change<string[]> {
  const album = albumView(prev, brandAlbum(prev, ownBrandId(prev, tenantId, userId), albumId), () => '');
  if (album.sold_as.length > 0) throw new ApiHttpError(albumOnMenuMessage(album.sold_as[0]), 409);
  if (album.owner_count > 0) throw new ApiHttpError(albumOwnedMessage(album.owner_count), 409);
  if (hasOpenClaim(prev, albumId)) throw new ApiHttpError(ALBUM_CLAIM_PENDING_MESSAGE, 409);
  return {
    next: {
      ...prev,
      digital_albums: prev.digital_albums.filter((a) => a.id !== albumId),
      digital_album_photos: prev.digital_album_photos.filter((p) => p.album_id !== albumId),
      digital_entitlements: prev.digital_entitlements.filter((e) => e.album_id !== albumId),
      // Receipts stay, like ON DELETE SET NULL.
      transactions: prev.transactions.map((tx) =>
        tx.items.some((line) => line.digital_album_id === albumId)
          ? {
              ...tx,
              items: tx.items.map((line) =>
                line.digital_album_id === albumId ? { ...line, digital_album_id: null } : line
              ),
            }
          : tx
      ),
    },
    result: prev.digital_album_photos.filter((p) => p.album_id === albumId).map((p) => p.id),
  };
}

/** Checks every limit and books the space. Returns the new photo's id. */
export function demoReservePhoto(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  payload: CreatePhotoRequest,
  userId: string
): Change<string> {
  ownBrandId(prev, tenantId, userId);
  brandAlbum(prev, tenantId, albumId);
  if (payload.master_size_bytes > DEMO_LIMITS.maxPhotoMb * BYTES_PER_MB) {
    throw new ApiHttpError(photoTooLargeMessage(DEMO_LIMITS.maxPhotoMb), 413);
  }
  const inAlbum = prev.digital_album_photos.filter((p) => p.album_id === albumId);
  if (inAlbum.length >= DEMO_LIMITS.maxPhotosPerAlbum) {
    throw new ApiHttpError(albumFullMessage(DEMO_LIMITS.maxPhotosPerAlbum), 409);
  }
  const needed = payload.master_size_bytes + payload.preview_size_bytes;
  const quota = quotaBytes(prev, tenantId);
  const left = quota - bytesOf(brandPhotos(prev, tenantId));
  if (needed > left) throw new ApiHttpError(boothFullMessage(left, quota), 409);
  if (bytesOf(prev.digital_album_photos) + needed > DEMO_LIMITS.maxStorageBytes) {
    throw new ApiHttpError(GLOBAL_FULL_MESSAGE, 507);
  }
  const photo: DigitalAlbumPhoto = {
    ...payload,
    id: createUuid(),
    album_id: albumId,
    filename: withExtension(payload.filename.trim() || 'photo', payload.mime_type),
    sort_order: inAlbum.reduce((max, p) => Math.max(max, p.sort_order), 0) + 1,
    uploaded_at: null,
    created_at: new Date().toISOString(),
  };
  return {
    next: { ...prev, digital_album_photos: [...prev.digital_album_photos, photo] },
    result: photo.id,
  };
}

export function demoConfirmPhoto(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  photoId: string,
  userId: string
): Change<string> {
  brandAlbum(prev, ownBrandId(prev, tenantId, userId), albumId);
  albumPhoto(prev, albumId, photoId);
  const now = new Date().toISOString();
  return {
    next: {
      ...prev,
      digital_album_photos: prev.digital_album_photos.map((p) =>
        p.id === photoId ? { ...p, uploaded_at: p.uploaded_at ?? now } : p
      ),
    },
    result: photoId,
  };
}

export function demoDeletePhoto(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  photoId: string,
  userId: string
): Change<string> {
  const album = albumView(prev, brandAlbum(prev, ownBrandId(prev, tenantId, userId), albumId), () => '');
  albumPhoto(prev, albumId, photoId);
  if (album.owner_count > 0) throw new ApiHttpError(photoOwnedMessage(album.owner_count), 409);
  if (hasOpenClaim(prev, albumId)) throw new ApiHttpError(ALBUM_CLAIM_PENDING_MESSAGE, 409);
  return {
    next: {
      ...prev,
      digital_album_photos: prev.digital_album_photos.filter((p) => p.id !== photoId),
      digital_albums: prev.digital_albums.map((a) =>
        a.cover_photo_id === photoId ? { ...a, cover_photo_id: null } : a
      ),
    },
    result: photoId,
  };
}

export function demoReorderPhotos(
  prev: DemoSeedDataset,
  tenantId: string,
  albumId: string,
  photoIds: readonly string[],
  userId: string
): Change<string> {
  brandAlbum(prev, ownBrandId(prev, tenantId, userId), albumId);
  const position = new Map(photoIds.map((id, index) => [id, index + 1]));
  const current = albumPhotos(prev, albumId);
  if (position.size !== photoIds.length || position.size !== current.length || current.some((p) => !position.has(p.id))) {
    throw new ApiHttpError(REORDER_MISMATCH_MESSAGE, 409);
  }
  return {
    next: {
      ...prev,
      digital_album_photos: prev.digital_album_photos.map((p) => ({
        ...p,
        sort_order: position.get(p.id) ?? p.sort_order,
      })),
    },
    result: albumId,
  };
}

/** Mirror of the menu item rules: physical clears the pack, the other types need one of the brand's own. */
export function demoItemType(
  ds: DemoSeedDataset,
  tenantId: string,
  change: { item_type?: ItemType; digital_album_id?: string | null },
  existing?: TenantItem
): Pick<TenantItem, 'item_type' | 'digital_album_id'> {
  const item_type = change.item_type ?? existing?.item_type ?? 'physical';
  if (item_type === 'physical') return { item_type, digital_album_id: null };
  const albumId = change.digital_album_id === undefined ? existing?.digital_album_id : change.digital_album_id;
  if (!albumId) throw new ApiHttpError(ITEM_NEEDS_ALBUM_MESSAGE, 422);
  return { item_type, digital_album_id: brandAlbum(ds, tenantId, albumId).id };
}

// ---------------------------------------------------------------------------
// Buyer
// ---------------------------------------------------------------------------
/** The packs a buyer owns, newest unlock first; one entry per album however often it was bought. */
export function demoMyPacks(ds: DemoSeedDataset, userId: string, previewUrl: PreviewUrl): PhotoPack[] {
  const firstUnlock = new Map<string, DemoSeedDataset['digital_entitlements'][number]>();
  for (const e of ds.digital_entitlements) {
    if (e.user_id !== userId || e.revoked_at !== null) continue;
    const known = firstUnlock.get(e.album_id);
    if (!known || Date.parse(e.granted_at) < Date.parse(known.granted_at)) firstUnlock.set(e.album_id, e);
  }
  const packs: PhotoPack[] = [];
  for (const e of firstUnlock.values()) {
    const album = ds.digital_albums.find((a) => a.id === e.album_id);
    if (!album) continue;
    const photos = albumPhotos(ds, album.id);
    const cover = photos.find((p) => p.id === album.cover_photo_id) ?? photos[0];
    packs.push({
      album_id: album.id,
      title: album.title,
      description: album.description,
      brand_name: ds.tenants.find((t) => t.id === album.tenant_id)?.brand_name ?? 'Booth',
      booth_id: e.booth_id,
      booth_number: ds.tenant_events.find((te) => te.id === e.booth_id)?.booth_number ?? '',
      event_id: e.event_id,
      event_name: ds.events.find((ev) => ev.id === e.event_id)?.name ?? 'Event',
      photo_count: photos.length,
      total_size_bytes: photos.reduce((sum, p) => sum + p.master_size_bytes, 0),
      unlocked_at: e.granted_at,
      cover_photo_id: cover?.id ?? null,
      cover_preview_url: cover ? previewUrl(cover.id) : null,
    });
  }
  return packs.sort((a, b) => Date.parse(b.unlocked_at) - Date.parse(a.unlocked_at) || a.title.localeCompare(b.title));
}

export function demoOpenPack(
  ds: DemoSeedDataset,
  albumId: string,
  userId: string,
  previewUrl: PreviewUrl
): PhotoPackDetail {
  const pack = demoMyPacks(ds, userId, previewUrl).find((p) => p.album_id === albumId);
  if (!pack) throw new ApiHttpError(NOT_IN_COLLECTION_MESSAGE, 403);
  return { pack, photos: albumPhotos(ds, albumId).map((p) => photoView(p, previewUrl)) };
}

/** A photo the caller may open: an active entitlement, or their own booth's album. Anything else is one 403. */
export function demoViewablePhoto(ds: DemoSeedDataset, photoId: string, userId: string): DigitalAlbumPhoto {
  const photo = ds.digital_album_photos.find((p) => p.id === photoId && p.uploaded_at !== null);
  const album = photo && ds.digital_albums.find((a) => a.id === photo.album_id);
  const allowed =
    album &&
    (ds.tenants.some((t) => t.id === album.tenant_id && t.owner_user_id === userId) ||
      ds.digital_entitlements.some((e) => e.album_id === album.id && e.user_id === userId && e.revoked_at === null));
  if (!photo || !allowed) throw new ApiHttpError(NOT_IN_COLLECTION_MESSAGE, 403);
  return photo;
}

// ---------------------------------------------------------------------------
// Organizer
// ---------------------------------------------------------------------------
function requireOrganizer(ds: DemoSeedDataset, userId: string): void {
  const user = ds.users.find((u) => u.id === userId);
  if (!user || !isOrganizer(hydrateUser(ds, user))) throw new ApiHttpError('Organizer access required.', 403);
}

export function demoStorageOverview(ds: DemoSeedDataset, userId: string): StorageOverview {
  requireOrganizer(ds, userId);
  const activeEvents = new Set(ds.events.filter((e) => e.status === 'active').map((e) => e.id));
  const banners = ds.events.flatMap((e) => (e.banner_url ? [dataUrlByteLength(e.banner_url)] : []));
  const bannerBytes = banners.reduce((sum, bytes) => sum + bytes, 0);
  return {
    used_bytes: bytesOf(ds.digital_album_photos) + bannerBytes,
    event_banner_count: banners.length,
    event_banner_bytes: bannerBytes,
    max_bytes: DEMO_LIMITS.maxStorageBytes,
    default_quota_mb: DEMO_LIMITS.defaultQuotaMb,
    brands: ds.tenants
      .map((t) => {
        const photos = brandPhotos(ds, t.id);
        const booths = ds.tenant_events.filter((te) => te.tenant_id === t.id && activeEvents.has(te.event_id));
        return {
          tenant_id: t.id,
          brand_name: t.brand_name,
          owner_username: ds.users.find((u) => u.id === t.owner_user_id)?.username ?? '',
          active_booth_numbers: [...new Set(booths.map((te) => te.booth_number))].sort(),
          album_count: ds.digital_albums.filter((a) => a.tenant_id === t.id).length,
          photo_count: photos.length,
          used_bytes: bytesOf(photos),
          storage_quota_mb: quotaOverride(ds, t.id),
          quota_bytes: quotaBytes(ds, t.id),
        };
      })
      .sort((a, b) => b.used_bytes - a.used_bytes || a.brand_name.localeCompare(b.brand_name)),
  };
}

export function demoSetStorageQuota(
  prev: DemoSeedDataset,
  tenantId: string,
  quotaMb: number | null,
  userId: string
): Change<StorageQuotaResponse> {
  requireOrganizer(prev, userId);
  if (!prev.tenants.some((t) => t.id === tenantId)) throw new ApiHttpError('Brand not found.', 404);
  const others = prev.brand_storage_quotas.filter((q) => q.tenant_id !== tenantId);
  const next = {
    ...prev,
    brand_storage_quotas: quotaMb === null ? others : [...others, { tenant_id: tenantId, storage_quota_mb: quotaMb }],
  };
  return {
    next,
    result: { tenant_id: tenantId, storage_quota_mb: quotaMb, quota_bytes: quotaBytes(next, tenantId) },
  };
}
