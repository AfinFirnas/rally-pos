/**
 * Turns a picked file into what gets uploaded: the master (the untouched
 * original, or a smaller re-encoded copy with Smart HD Optimize) and a light
 * WebP preview. Runs in photoWorker.ts, or on the page where workers can't draw.
 */
import type { PhotoMimeType } from '../../types/types';
import { BYTES_PER_MB, photoTooLargeMessage } from './digitalContracts';
import {
  fitWithin,
  OPTIMIZE_LONG_EDGE,
  OPTIMIZE_QUALITY,
  PREVIEW_LONG_EDGE,
  PREVIEW_MIME,
  PREVIEW_QUALITIES,
  PREVIEW_TARGET_BYTES,
  sniffPhotoType,
  UNREADABLE_MESSAGE,
  withExtension,
  WRONG_TYPE_MESSAGE,
} from './photoRules';

export interface PrepareOptions {
  optimize: boolean;
  maxPhotoBytes: number;
}

export interface PreparedPhoto {
  filename: string;
  mime_type: PhotoMimeType;
  master: Blob;
  preview: Blob;
  width: number;
  height: number;
  /** false when Optimize was on but the original was kept (already small, or transparent). */
  optimized: boolean;
}

type Canvas = OffscreenCanvas | HTMLCanvasElement;

export async function preparePhoto(file: File, options: PrepareOptions): Promise<PreparedPhoto> {
  const mimeType = sniffPhotoType(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
  if (!mimeType) throw new Error(WRONG_TYPE_MESSAGE);
  const image = await decode(file);
  try {
    const preview = await encodePreview(image);
    const smaller = options.optimize && mimeType !== 'image/webp' ? await optimize(image, file, mimeType) : null;
    const master = smaller?.blob ?? file;
    if (master.size > options.maxPhotoBytes) {
      throw new Error(photoTooLargeMessage(Math.floor(options.maxPhotoBytes / BYTES_PER_MB)));
    }
    const type = smaller ? 'image/jpeg' : mimeType;
    return {
      filename: withExtension(file.name, type),
      mime_type: type,
      master,
      preview,
      width: smaller?.width ?? image.width,
      height: smaller?.height ?? image.height,
      optimized: smaller !== null,
    };
  } finally {
    image.close();
  }
}

/** Decoded upright: the camera's EXIF rotation is applied. */
async function decode(file: Blob): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error(UNREADABLE_MESSAGE);
  }
}

function draw(image: ImageBitmap, longEdge: number): { canvas: Canvas; context: CanvasRenderingContext2D } {
  const { width, height } = fitWithin(image.width, image.height, longEdge);
  let canvas: Canvas;
  if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(width, height);
  } else {
    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
  }
  // Both canvas kinds share the few 2D calls used here.
  const context = canvas.getContext('2d') as CanvasRenderingContext2D | null;
  if (!context) throw new Error(UNREADABLE_MESSAGE);
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, width, height);
  return { canvas, context };
}

function toBlob(canvas: Canvas, type: string, quality: number): Promise<Blob | null> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality });
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encodePreview(image: ImageBitmap): Promise<Blob> {
  const { canvas, context } = draw(image, PREVIEW_LONG_EDGE);
  let pixels: ImageData | null = null;
  let preview: Blob | null = null;
  for (const quality of PREVIEW_QUALITIES) {
    if (!pixels) {
      preview = await toBlob(canvas, PREVIEW_MIME, quality);
      // Safari cannot write WebP and silently returns a PNG: use the bundled encoder there.
      if (preview?.type !== PREVIEW_MIME) pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    }
    if (pixels) {
      const { default: encodeWebp } = await import('@jsquash/webp/encode');
      preview = new Blob([await encodeWebp(pixels, { quality: Math.round(quality * 100) })], { type: PREVIEW_MIME });
    }
    if (preview && preview.size <= PREVIEW_TARGET_BYTES) break;
  }
  if (!preview) throw new Error(UNREADABLE_MESSAGE);
  return preview;
}

/**
 * Progressive JPEG at quality 90, at most 6000 px on the long edge. null keeps
 * the original: it is transparent, already smaller, or too big for this device.
 */
async function optimize(
  image: ImageBitmap,
  original: Blob,
  mimeType: PhotoMimeType
): Promise<{ blob: Blob; width: number; height: number } | null> {
  try {
    const { canvas, context } = draw(image, OPTIMIZE_LONG_EDGE);
    const { width, height } = canvas;
    const pixels = context.getImageData(0, 0, width, height);
    if (mimeType === 'image/png' && hasTransparency(pixels.data)) return null;
    const { default: encodeJpeg } = await import('@jsquash/jpeg/encode');
    const blob = new Blob([await encodeJpeg(pixels, { quality: OPTIMIZE_QUALITY, progressive: true })], {
      type: 'image/jpeg',
    });
    return blob.size < original.size ? { blob, width, height } : null;
  } catch (err) {
    console.warn('[RallyPOS] Smart HD Optimize skipped, keeping the original:', err);
    return null;
  }
}

export function hasTransparency(rgba: Uint8ClampedArray): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
}
