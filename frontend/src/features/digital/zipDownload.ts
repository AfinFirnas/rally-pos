/** Downloads: one photo, or a whole pack zipped here in the browser. */
import { ApiHttpError } from '../../services/api/http';
import { digitalApi } from './digitalApi';
import { uniqueFilenames } from './photoRules';

export interface ZipSource {
  id: string;
  filename: string;
}

export interface ZipOptions {
  signal: AbortSignal;
  /** `packed` photos are in the archive so far. */
  onProgress: (packed: number, total: number) => void;
  fetchPhoto?: (photo: ZipSource, signal: AbortSignal) => Promise<Uint8Array>;
}

const FETCH_ATTEMPTS = 3;

export const zipProgressLabel = (packed: number, total: number) =>
  `Packing ${Math.min(packed + 1, total)} / ${total} photos...`;

/**
 * Photos are already compressed, so they are stored as they are. Only one or
 * two are in memory at a time; the finished parts are Blobs, which the browser
 * can keep on disk.
 */
export async function zipPhotos(photos: readonly ZipSource[], options: ZipOptions): Promise<Blob> {
  const { signal, onProgress, fetchPhoto = fetchMaster } = options;
  // Only "Download All" needs the ZIP library.
  const { Zip, ZipPassThrough } = await import('fflate');
  signal.throwIfAborted();
  const parts: Blob[] = [];
  let chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((err, chunk) => {
    if (err) failure = err;
    else chunks.push(chunk);
  });
  const flush = () => {
    if (failure) throw failure;
    parts.push(new Blob(chunks as Uint8Array<ArrayBuffer>[]));
    chunks = [];
  };
  const load = (index: number) => {
    const bytes = fetchPhoto(photos[index], signal);
    bytes.catch(() => undefined); // reported when the loop awaits it
    return bytes;
  };

  const names = uniqueFilenames(photos.map((p) => p.filename));
  let next = photos.length > 0 ? load(0) : null;
  for (let i = 0; next; i += 1) {
    onProgress(i, photos.length);
    const current = next;
    const bytes = await current;
    signal.throwIfAborted();
    next = i + 1 < photos.length ? load(i + 1) : null;
    const entry = new ZipPassThrough(names[i]);
    zip.add(entry);
    entry.push(bytes, true);
    flush();
  }
  zip.end();
  flush();
  onProgress(photos.length, photos.length);
  return new Blob(parts, { type: 'application/zip' });
}

/** The full-size file. Every try asks for a fresh link: links expire after 5 minutes. */
async function fetchMaster(photo: ZipSource, signal: AbortSignal): Promise<Uint8Array> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const link = await digitalApi.getPhotoDownloadLink(photo.id);
      const res = await fetch(link.url, { signal });
      if (!res.ok) throw new Error(`Storage answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      // 4xx: the pack was taken back or the photo deleted; trying again won't help.
      const isFinal = err instanceof ApiHttpError && err.status >= 400 && err.status < 500;
      if (signal.aborted || isFinal) throw err;
      if (attempt === FETCH_ATTEMPTS) {
        throw new Error(`"${photo.filename}" could not be downloaded. Check your internet and try again.`);
      }
    }
  }
}

/** Save the full-size photo via a freshly signed link. */
export async function downloadPhoto(photoId: string): Promise<void> {
  const link = await digitalApi.getPhotoDownloadLink(photoId);
  saveUrl(link.url, link.filename);
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  saveUrl(url, filename);
  // Safari reads the Blob only after the click returns.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function saveUrl(url: string, filename: string): void {
  const link = document.createElement('a');
  link.href = url;
  // Links to another origin ignore this; those answer with Content-Disposition.
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
