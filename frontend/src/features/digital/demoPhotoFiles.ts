/**
 * Demo Mode photo files. Uploads stay in this browser (IndexedDB, or memory
 * where that is missing); the seeded packs are drawn by demoPhotoArt.ts, so
 * nothing is loaded from the internet.
 */
import { ApiHttpError } from '../../services/api/http';
import { PHOTO_NOT_FOUND_MESSAGE } from './digitalContracts';
import { demoArtSvg, renderDemoArtJpeg, svgDataUri } from './demoPhotoArt';

export type PhotoVariant = 'master' | 'preview';

const DB_NAME = 'rallypos_demo_photos_v1';
const STORE = 'files';

const memoryFiles = new Map<string, Blob>();
/** Object URLs already handed out, by file key. */
const objectUrls = new Map<string, string>();
let database: Promise<IDBDatabase | null> | null = null;

const fileKey = (photoId: string, variant: PhotoVariant) => `${photoId}/${variant}`;

function openDatabase(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null); // e.g. blocked in private windows
    }
  });
  return database;
}

async function inStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  const db = await openDatabase();
  if (!db) return null;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function storeDemoFile(photoId: string, variant: PhotoVariant, file: Blob): Promise<void> {
  const key = fileKey(photoId, variant);
  try {
    if ((await inStore('readwrite', (store) => store.put(file, key))) !== null) return;
  } catch {
    // The browser's storage is full: keep the file until the tab closes.
  }
  memoryFiles.set(key, file);
}

function rememberUrl(key: string, file: Blob): string {
  const url = URL.createObjectURL(file);
  objectUrls.set(key, url);
  return url;
}

/** A link to one file of a photo; full-size sample photos are rendered on first use. */
export async function demoFileUrl(photoId: string, variant: PhotoVariant): Promise<string> {
  const key = fileKey(photoId, variant);
  const known = objectUrls.get(key);
  if (known) return known;
  const stored = memoryFiles.get(key) ?? (await inStore<Blob | undefined>('readonly', (store) => store.get(key)));
  if (stored) return objectUrls.get(key) ?? rememberUrl(key, stored);
  const art = demoArtSvg(photoId);
  if (!art) throw new ApiHttpError(PHOTO_NOT_FOUND_MESSAGE, 404);
  if (variant === 'preview') return svgDataUri(art.svg);
  return rememberUrl(key, await renderDemoArtJpeg(art));
}

/** Preview links for many photos at once; a file that got lost shows as an empty link. */
export async function demoPreviewUrls(photoIds: readonly string[]): Promise<(photoId: string) => string> {
  const links = new Map(
    await Promise.all(
      photoIds.map(async (id) => [id, await demoFileUrl(id, 'preview').catch(() => '')] as const)
    )
  );
  return (photoId) => links.get(photoId) ?? '';
}

export async function deleteDemoFiles(photoIds: readonly string[]): Promise<void> {
  for (const photoId of photoIds) {
    for (const variant of ['master', 'preview'] as const) {
      const key = fileKey(photoId, variant);
      const url = objectUrls.get(key);
      if (url) URL.revokeObjectURL(url);
      objectUrls.delete(key);
      memoryFiles.delete(key);
      await inStore('readwrite', (store) => store.delete(key)).catch(() => null);
    }
  }
}

/** Demo reset: forget every uploaded file. */
export async function clearDemoFiles(): Promise<void> {
  for (const url of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
  memoryFiles.clear();
  await inStore('readwrite', (store) => store.clear()).catch(() => null);
}
