/** Pure rules and formatting for photo files. No DOM, so tests run them directly. */
import type { PhotoMimeType } from '../../types/types';
import { BYTES_PER_MB, photoTooLargeMessage } from './digitalContracts';

export const PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp';
export const PREVIEW_MIME = 'image/webp';
export const PREVIEW_LONG_EDGE = 1600;
export const PREVIEW_TARGET_BYTES = 250_000;
/** Tried in order until the preview is small enough. */
export const PREVIEW_QUALITIES = [0.82, 0.72, 0.6, 0.48, 0.36] as const;
export const OPTIMIZE_LONG_EDGE = 6000;
export const OPTIMIZE_QUALITY = 90;
/** Larger originals are not even decoded: that would freeze phones. */
export const MAX_SOURCE_BYTES = 300 * BYTES_PER_MB;

export const WRONG_TYPE_MESSAGE = 'Only JPG, PNG and WebP photos can be uploaded.';
export const UNREADABLE_MESSAGE = 'This file could not be opened as a photo.';

const EXTENSIONS: Record<PhotoMimeType, readonly string[]> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
};
const MIME_TYPES = Object.keys(EXTENSIONS) as PhotoMimeType[];

/** The type a file claims to be. Some systems leave `type` empty, so the name counts too. */
export function claimedPhotoType(file: { name: string; type: string }): PhotoMimeType | null {
  const name = file.name.toLowerCase();
  return (
    MIME_TYPES.find((mime) => mime === file.type) ??
    (file.type ? null : MIME_TYPES.find((mime) => EXTENSIONS[mime].some((ext) => name.endsWith(ext)))) ??
    null
  );
}

/** What the first bytes really are (same check as the backend). */
export function sniffPhotoType(head: Uint8Array): PhotoMimeType | null {
  const starts = (bytes: readonly number[], at = 0) => bytes.every((b, i) => head[at + i] === b);
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

/** Why a picked file cannot be uploaded, or null. Optimizing may still shrink a file that is too big. */
export function rejectPhotoFile(
  file: { name: string; type: string; size: number },
  options: { maxPhotoBytes: number; optimize: boolean }
): string | null {
  const type = claimedPhotoType(file);
  if (!type) return WRONG_TYPE_MESSAGE;
  if (file.size === 0) return UNREADABLE_MESSAGE;
  const shrinks = options.optimize && type !== 'image/webp';
  const limit = shrinks ? Math.max(MAX_SOURCE_BYTES, options.maxPhotoBytes) : options.maxPhotoBytes;
  if (file.size <= limit) return null;
  const message = photoTooLargeMessage(Math.floor(options.maxPhotoBytes / BYTES_PER_MB));
  return shrinks || type === 'image/webp' ? message : `${message} Turn on Smart HD Optimize to shrink it.`;
}

/** Scale down (never up) so the longer side is at most `longEdge`. */
export function fitWithin(width: number, height: number, longEdge: number): { width: number; height: number } {
  const scale = Math.min(1, longEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function withExtension(filename: string, mime: PhotoMimeType): string {
  if (EXTENSIONS[mime].some((ext) => filename.toLowerCase().endsWith(ext))) return filename;
  return `${filename.replace(/\.(jpe?g|png|webp)$/i, '')}${EXTENSIONS[mime][0]}`;
}

/** Unique names for one ZIP: "a.jpg", "a (2).jpg". Case-insensitive, as on Windows and macOS. */
export function uniqueFilenames(names: readonly string[]): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${stem} (${n})${extension}`;
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/** A file name for a pack's ZIP: "Kitsune Ink Studio - Fox Shrine.zip". */
export function zipFilename(brandName: string, title: string): string {
  const clean = `${brandName} - ${title}`
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150)
    .replace(/[. ]+$/, '');
  return `${clean || 'Photo pack'}.zip`;
}

/** 1 MB = 1,000,000 bytes, like the quotas. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(bytes >= 10_000_000_000 ? 1 : 2)} GB`;
  if (bytes >= BYTES_PER_MB) return `${(bytes / BYTES_PER_MB).toFixed(bytes >= 100 * BYTES_PER_MB ? 0 : 1)} MB`;
  return `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1000))} KB`;
}

export const photoCountLabel = (count: number) => `${count} photo${count === 1 ? '' : 's'}`;

/** Move one entry of a list; out-of-range moves change nothing. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from === to || from < 0 || to < 0 || from >= next.length || to >= next.length) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
