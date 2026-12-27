// Event banners (Phase 26): what an organizer may upload, checked before
// anything is sent. The server checks again and makes the final file itself
// (backend/app/events/banner_image.py). Same wording as the backend.

import { encodeSmallDataUrl, loadImageFile } from '../../lib/squareImage';
import { claimedPhotoType, fitWithin, sniffPhotoType } from '../digital/photoRules';

export const BANNER_ACCEPT = 'image/jpeg,image/png,image/webp';
export const MAX_BANNER_BYTES = 8 * 1024 * 1024;
export const BANNER_HINT =
  'Recommended 16:9 (e.g. 1600×900px) · Center key artwork for desktop & mobile · Max 8 MB';

export const BANNER_TYPE_MESSAGE = 'Choose a JPG, PNG or WebP image to upload.';
export const BANNER_TOO_LARGE_MESSAGE = 'Banner images can be up to 8 MB.';
export const BANNER_UNREADABLE_MESSAGE = 'This file could not be opened as a JPG, PNG or WebP image.';

/** Throws the message to show when the file cannot be a banner. */
export async function checkBannerFile(file: File): Promise<void> {
  if (!claimedPhotoType(file)) throw new Error(BANNER_TYPE_MESSAGE);
  if (file.size > MAX_BANNER_BYTES) throw new Error(BANNER_TOO_LARGE_MESSAGE);
  if (!sniffPhotoType(new Uint8Array(await file.slice(0, 16).arrayBuffer()))) {
    throw new Error(BANNER_UNREADABLE_MESSAGE);
  }
}

const DEMO_BANNER_LONG_EDGE = 1280;
/** The whole demo lives in localStorage, which holds about 5 million characters. */
const DEMO_BANNER_MAX_LENGTH = 400_000;

/** Demo Mode has no file storage: the banner is kept as a small data URL. */
export async function demoBannerDataUrl(file: File): Promise<string> {
  const { img, release } = await loadImageFile(file, BANNER_UNREADABLE_MESSAGE);
  try {
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight, DEMO_BANNER_LONG_EDGE);
    return encodeSmallDataUrl(
      width,
      height,
      (ctx) => ctx.drawImage(img, 0, 0, width, height),
      DEMO_BANNER_MAX_LENGTH
    );
  } finally {
    release();
  }
}
