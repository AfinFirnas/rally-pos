// ============================================================================
// 1:1 SQUARE IMAGE CROP & COMPRESS (stamp mascots, profile avatars, POS tiles)
//
// Every user photo goes through the same pipeline: center-crop to a square,
// scale to 256x256, then encode as WebP (JPEG where the browser cannot encode
// WebP), stepping the quality down until the data URL fits the size cap. The
// result is stored as-is (users.avatar_url, tenant_items.image_url,
// tenants.default_stamp_image_url), so keeping it small keeps every API
// payload and the Demo Mode localStorage small too.
// ============================================================================

export const SQUARE_IMAGE_SIZE = 256;
/** Target for the stored data URL (~90 KB of image bytes). */
export const MAX_SQUARE_IMAGE_DATA_URL_LENGTH = 120_000;
/** Mirror of backend app/media.py MAX_IMAGE_URL_LENGTH. */
export const SERVER_MAX_IMAGE_URL_LENGTH = 400_000;
/** Refuse to decode absurdly large source files (camera RAW dumps etc.). */
export const MAX_SOURCE_IMAGE_BYTES = 20 * 1024 * 1024;

const QUALITY_STEPS = [0.88, 0.8, 0.7, 0.6, 0.5, 0.4] as const;
/** JPEG has no alpha: transparent pixels are filled with the Tokyo Midnight surface. */
const JPEG_BACKGROUND = '#141924';

export interface SquareCrop {
  sx: number;
  sy: number;
  side: number;
}

/** Largest centered square inside a width x height image. */
export function centerSquareCrop(width: number, height: number): SquareCrop {
  const side = Math.max(0, Math.min(width, height));
  return {
    sx: Math.floor((width - side) / 2),
    sy: Math.floor((height - side) / 2),
    side,
  };
}

/** Approximate decoded byte size of a base64 data URL (0 for anything else). */
export function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * The same rule the API applies to avatars and item images: raster data URLs
 * or site-relative paths, under the server size cap. Links to other sites are
 * rejected (they would tell that site who looks at the picture), and so are SVG
 * data URLs (they are only used for the built-in stamp presets).
 */
export function isAcceptableSquareImageUrl(value: string): boolean {
  const v = value.trim();
  if (!v || v.length > SERVER_MAX_IMAGE_URL_LENGTH) return false;
  return (
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(v) ||
    /^\/(?![/\\])[^\s"'<>\\]*$/.test(v)
  );
}

export interface CropSquareOptions {
  /** Output edge in pixels (default 256). */
  size?: number;
  /** Max data URL length (default MAX_SQUARE_IMAGE_DATA_URL_LENGTH). */
  maxLength?: number;
}

/** Decode a picked file, upright. `release` frees it once it is drawn. */
export function loadImageFile(
  file: File,
  unreadableMessage = 'Could not read that image. Try a JPG, PNG or WebP photo.'
): Promise<{ img: HTMLImageElement; release: () => void }> {
  const objectUrl = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ img: image, release: () => URL.revokeObjectURL(objectUrl) });
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(unreadableMessage));
    };
    image.src = objectUrl;
  });
}

/**
 * Draws on a width x height canvas and returns it as a data URL of at most
 * `maxLength` characters (WebP, or JPEG where WebP encoding is unsupported).
 * Throws a user-facing Error when even the lowest quality is too long.
 */
export function encodeSmallDataUrl(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
  maxLength: number
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  draw(ctx);

  // Browsers that cannot encode WebP silently return a PNG instead.
  const supportsWebp = canvas.toDataURL('image/webp', 0.8).startsWith('data:image/webp');
  if (!supportsWebp) {
    // Flatten onto an opaque background before encoding JPEG.
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = JPEG_BACKGROUND;
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';
  }
  const mime = supportsWebp ? 'image/webp' : 'image/jpeg';

  for (const quality of QUALITY_STEPS) {
    const dataUrl = canvas.toDataURL(mime, quality);
    if (dataUrl.length <= maxLength) return dataUrl;
  }
  throw new Error('Could not compress that photo enough. Try a simpler or smaller image.');
}

/**
 * Center-crops an uploaded image file to a compressed 1:1 square data URL
 * (WebP, or JPEG where WebP encoding is unsupported). Throws an Error with a
 * user-facing message when the file is not an image or cannot be compressed
 * under the size cap.
 */
export async function cropImageToSquareDataUrl(
  file: File,
  options: CropSquareOptions = {}
): Promise<string> {
  const size = options.size ?? SQUARE_IMAGE_SIZE;
  const maxLength = options.maxLength ?? MAX_SQUARE_IMAGE_DATA_URL_LENGTH;

  if (file.type && !file.type.startsWith('image/')) {
    throw new Error('Please choose an image file (JPG, PNG or WebP).');
  }
  if (file.size > MAX_SOURCE_IMAGE_BYTES) {
    throw new Error('That photo is over 20 MB. Please choose a smaller image.');
  }

  const { img, release } = await loadImageFile(file);
  try {
    const { sx, sy, side } = centerSquareCrop(img.naturalWidth, img.naturalHeight);
    if (side === 0) throw new Error('That image is empty.');
    return encodeSmallDataUrl(
      size,
      size,
      (ctx) => ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size),
      maxLength
    );
  } finally {
    release();
  }
}
