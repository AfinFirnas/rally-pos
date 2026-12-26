/** Photo packs: seller albums and uploads, the buyer's My Collection, organizer quotas. */
import { getAuthToken, resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { API_BASE_URL, ApiHttpError, isRemoteApiConfigured, requestWithFallback } from '../../services/api/http';
import { loadLocalDataset, mutateLocalDataset } from '../../services/api/localStore';
import type { DemoSeedDataset } from '../../types/types';
import {
  demoAlbumDetail,
  demoConfirmPhoto,
  demoCreateAlbum,
  demoDeleteAlbum,
  demoDeletePhoto,
  demoListAlbums,
  demoMyPacks,
  demoOpenPack,
  demoReorderPhotos,
  demoReservePhoto,
  demoSetStorageQuota,
  demoStorageOverview,
  demoUpdateAlbum,
  demoViewablePhoto,
  type PreviewUrl,
} from './demoPacks';
import { deleteDemoFiles, demoFileUrl, demoPreviewUrls, storeDemoFile, type PhotoVariant } from './demoPhotoFiles';
import {
  OFFLINE_MESSAGE,
  type Album,
  type AlbumDetail,
  type AlbumFields,
  type AlbumPhoto,
  type AlbumsResponse,
  type CreatePhotoRequest,
  type PhotoLink,
  type PhotoPack,
  type PhotoPackDetail,
  type PhotoUploadIntent,
  type SignedUpload,
  type StorageOverview,
  type StorageQuotaResponse,
  type UpdateAlbumRequest,
} from './digitalContracts';

const DEMO_UPLOAD_PREFIX = 'demo-upload:';

const albumsPath = (tenantId: string) => `/api/tenants/${encodeURIComponent(tenantId)}/albums`;
const albumPath = (tenantId: string, albumId: string) => `${albumsPath(tenantId)}/${encodeURIComponent(albumId)}`;
const photoPath = (tenantId: string, albumId: string, photoId: string) =>
  `${albumPath(tenantId, albumId)}/photos/${encodeURIComponent(photoId)}`;

/**
 * Like requestWithFallback, except that someone signed in to the real backend
 * never gets Demo Mode packs (or uploads into them) when the connection drops.
 */
function request<T>(path: string, options: RequestInit, demo: () => T | Promise<T>): Promise<T> {
  const token = getAuthToken();
  const isLiveSession = isRemoteApiConfigured && token !== null && !token.startsWith('local-jwt-');
  return requestWithFallback(path, options, () => {
    if (isLiveSession) throw new ApiHttpError(OFFLINE_MESSAGE, 503);
    return demo();
  });
}

/** Local storage links are relative to the API; R2 links are absolute. */
const absolute = (url: string) => (url.startsWith('/') ? `${API_BASE_URL}${url}` : url);

const withPhotoLink = (photo: AlbumPhoto): AlbumPhoto => ({ ...photo, preview_url: absolute(photo.preview_url) });
const withCoverLink = <T extends Album | PhotoPack>(row: T): T => ({
  ...row,
  cover_preview_url: row.cover_preview_url && absolute(row.cover_preview_url),
});
const withAlbumLinks = (detail: AlbumDetail): AlbumDetail => ({
  ...detail,
  album: withCoverLink(detail.album),
  photos: detail.photos.map(withPhotoLink),
});

/** Run a Demo Mode view with working photo links. */
async function demoView<T>(view: (ds: DemoSeedDataset, previewUrl: PreviewUrl) => T): Promise<T> {
  const ds = loadLocalDataset();
  view(ds, () => ''); // access checks first, before any file is touched
  return view(ds, await demoPreviewUrls(ds.digital_album_photos.map((p) => p.id)));
}

const demoDetail = (tenantId: string, albumId: string) =>
  demoView((ds, previewUrl) => demoAlbumDetail(ds, tenantId, albumId, resolveCurrentLocalUserId(), previewUrl));

async function photoLink(photoId: string, variant: PhotoVariant): Promise<PhotoLink> {
  const kind = variant === 'master' ? 'download-url' : 'preview-url';
  const link = await request<PhotoLink>(
    `/api/collection/photos/${encodeURIComponent(photoId)}/${kind}`,
    { method: 'GET' },
    async () => {
      const photo = demoViewablePhoto(loadLocalDataset(), photoId, resolveCurrentLocalUserId());
      return { url: await demoFileUrl(photoId, variant), filename: photo.filename };
    }
  );
  return { url: absolute(link.url), filename: link.filename };
}

export const digitalApi = {
  // -------------------------------------------------------------------------
  // Seller
  // -------------------------------------------------------------------------
  async getBoothAlbums(tenantId: string): Promise<AlbumsResponse> {
    const res = await request<AlbumsResponse>(albumsPath(tenantId), { method: 'GET' }, () =>
      demoView((ds, previewUrl) => demoListAlbums(ds, tenantId, resolveCurrentLocalUserId(), previewUrl))
    );
    return { ...res, albums: res.albums.map(withCoverLink) };
  },

  async createAlbum(tenantId: string, fields: AlbumFields): Promise<AlbumDetail> {
    return withAlbumLinks(
      await request<AlbumDetail>(albumsPath(tenantId), { method: 'POST', body: JSON.stringify(fields) }, () =>
        demoDetail(
          tenantId,
          mutateLocalDataset((prev) => demoCreateAlbum(prev, tenantId, fields, resolveCurrentLocalUserId()))
        )
      )
    );
  },

  async getAlbum(tenantId: string, albumId: string): Promise<AlbumDetail> {
    return withAlbumLinks(
      await request<AlbumDetail>(albumPath(tenantId, albumId), { method: 'GET' }, () => demoDetail(tenantId, albumId))
    );
  },

  async updateAlbum(tenantId: string, albumId: string, change: UpdateAlbumRequest): Promise<AlbumDetail> {
    return withAlbumLinks(
      await request<AlbumDetail>(
        albumPath(tenantId, albumId),
        { method: 'PATCH', body: JSON.stringify(change) },
        () =>
          demoDetail(
            tenantId,
            mutateLocalDataset((prev) => demoUpdateAlbum(prev, tenantId, albumId, change, resolveCurrentLocalUserId()))
          )
      )
    );
  },

  async deleteAlbum(tenantId: string, albumId: string): Promise<void> {
    await request<unknown>(albumPath(tenantId, albumId), { method: 'DELETE' }, () =>
      deleteDemoFiles(
        mutateLocalDataset((prev) => demoDeleteAlbum(prev, tenantId, albumId, resolveCurrentLocalUserId()))
      )
    );
  },

  /** Checks every limit, books the space and returns one upload link per file. */
  async startPhotoUpload(tenantId: string, albumId: string, photo: CreatePhotoRequest): Promise<PhotoUploadIntent> {
    const intent = await request<PhotoUploadIntent>(
      `${albumPath(tenantId, albumId)}/photos`,
      { method: 'POST', body: JSON.stringify(photo) },
      () => {
        const photoId = mutateLocalDataset((prev) =>
          demoReservePhoto(prev, tenantId, albumId, photo, resolveCurrentLocalUserId())
        );
        const upload = (variant: PhotoVariant): SignedUpload => ({
          url: `${DEMO_UPLOAD_PREFIX}${photoId}/${variant}`,
          headers: {},
        });
        return { photo_id: photoId, master_upload: upload('master'), preview_upload: upload('preview') };
      }
    );
    const ready = (upload: SignedUpload) => ({ ...upload, url: absolute(upload.url) });
    return { ...intent, master_upload: ready(intent.master_upload), preview_upload: ready(intent.preview_upload) };
  },

  /** Send one file straight to storage. The link is the permission: no session token goes along. */
  async uploadFile(
    upload: SignedUpload,
    file: Blob,
    options: { signal?: AbortSignal; onProgress?: (sentBytes: number) => void } = {}
  ): Promise<void> {
    if (upload.url.startsWith(DEMO_UPLOAD_PREFIX)) {
      const [photoId, variant] = upload.url.slice(DEMO_UPLOAD_PREFIX.length).split('/');
      await storeDemoFile(photoId, variant as PhotoVariant, file);
      options.onProgress?.(file.size);
      return;
    }
    await putFile(upload, file, options);
  },

  async completePhotoUpload(tenantId: string, albumId: string, photoId: string): Promise<AlbumDetail> {
    return withAlbumLinks(
      await request<AlbumDetail>(`${photoPath(tenantId, albumId, photoId)}/complete`, { method: 'POST' }, () => {
        mutateLocalDataset((prev) => demoConfirmPhoto(prev, tenantId, albumId, photoId, resolveCurrentLocalUserId()));
        return demoDetail(tenantId, albumId);
      })
    );
  },

  /** Also cancels an upload that has not finished. */
  async deletePhoto(tenantId: string, albumId: string, photoId: string): Promise<void> {
    await request<unknown>(photoPath(tenantId, albumId, photoId), { method: 'DELETE' }, () => {
      mutateLocalDataset((prev) => demoDeletePhoto(prev, tenantId, albumId, photoId, resolveCurrentLocalUserId()));
      return deleteDemoFiles([photoId]);
    });
  },

  async reorderPhotos(tenantId: string, albumId: string, photoIds: readonly string[]): Promise<AlbumDetail> {
    return withAlbumLinks(
      await request<AlbumDetail>(
        `${albumPath(tenantId, albumId)}/photos/order`,
        { method: 'PUT', body: JSON.stringify({ photo_ids: photoIds }) },
        () => {
          mutateLocalDataset((prev) => demoReorderPhotos(prev, tenantId, albumId, photoIds, resolveCurrentLocalUserId()));
          return demoDetail(tenantId, albumId);
        }
      )
    );
  },

  // -------------------------------------------------------------------------
  // Buyer: My Collection
  // -------------------------------------------------------------------------
  async getMyPhotoPacks(): Promise<PhotoPack[]> {
    const res = await request<{ packs: PhotoPack[] }>('/api/collection/albums', { method: 'GET' }, async () => ({
      packs: await demoView((ds, previewUrl) => demoMyPacks(ds, resolveCurrentLocalUserId(), previewUrl)),
    }));
    return res.packs.map(withCoverLink);
  },

  async openPhotoPack(albumId: string): Promise<PhotoPackDetail> {
    const res = await request<PhotoPackDetail>(
      `/api/collection/albums/${encodeURIComponent(albumId)}`,
      { method: 'GET' },
      () => demoView((ds, previewUrl) => demoOpenPack(ds, albumId, resolveCurrentLocalUserId(), previewUrl))
    );
    return { pack: withCoverLink(res.pack), photos: res.photos.map(withPhotoLink) };
  },

  /** Links expire after 5 minutes; these two hand out a fresh one. */
  getPhotoPreviewLink: (photoId: string) => photoLink(photoId, 'preview'),
  getPhotoDownloadLink: (photoId: string) => photoLink(photoId, 'master'),

  // -------------------------------------------------------------------------
  // Organizer
  // -------------------------------------------------------------------------
  async getStorageOverview(): Promise<StorageOverview> {
    return request<StorageOverview>('/api/organizer/storage', { method: 'GET' }, () =>
      demoStorageOverview(loadLocalDataset(), resolveCurrentLocalUserId())
    );
  },

  /** null goes back to the server default. */
  async setStorageQuota(tenantId: string, quotaMb: number | null): Promise<StorageQuotaResponse> {
    return request<StorageQuotaResponse>(
      `/api/organizer/storage/brands/${encodeURIComponent(tenantId)}`,
      { method: 'PATCH', body: JSON.stringify({ storage_quota_mb: quotaMb }) },
      () => mutateLocalDataset((prev) => demoSetStorageQuota(prev, tenantId, quotaMb, resolveCurrentLocalUserId()))
    );
  },
};

/** XMLHttpRequest because fetch() reports no upload progress. */
function putFile(
  upload: SignedUpload,
  file: Blob,
  { signal, onProgress }: { signal?: AbortSignal; onProgress?: (sentBytes: number) => void }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const settle = (finish: () => void) => () => {
      signal?.removeEventListener('abort', abort);
      finish();
    };
    xhr.open('PUT', upload.url);
    for (const [name, value] of Object.entries(upload.headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => onProgress?.(e.loaded);
    xhr.onload = settle(() =>
      // 412: an earlier try already stored this very file (links never overwrite).
      (xhr.status >= 200 && xhr.status < 300) || xhr.status === 412
        ? resolve()
        : reject(new ApiHttpError('The upload did not finish. Please try this photo again.', xhr.status))
    );
    xhr.onerror = settle(() => reject(new ApiHttpError(OFFLINE_MESSAGE, 503)));
    xhr.onabort = settle(() => reject(new DOMException('Upload cancelled', 'AbortError')));
    if (signal?.aborted) return reject(new DOMException('Upload cancelled', 'AbortError'));
    signal?.addEventListener('abort', abort);
    xhr.send(file);
  });
}
