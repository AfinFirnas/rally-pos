// ============================================================================
// BOOTH QRIS IMAGE (device-local)
//
// The static QRIS code a brand shows buyers. There is no database column for
// it yet, so it is kept per brand in this browser's localStorage and shown in
// the POS "Awaiting QRIS Payment" step when configured. Storage can be
// unavailable (private mode, blocked site data); every access is guarded and
// the POS works without it.
// ============================================================================

const KEY_PREFIX = 'rallypos_qris_image_v1:';
/** localStorage is ~5 MB per origin; keep uploaded images well below that. */
export const MAX_QRIS_IMAGE_BYTES = 1_500_000;

export function loadQrisImage(tenantId: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(KEY_PREFIX + tenantId) || null;
  } catch {
    return null;
  }
}

/** Returns false when the browser refused to store it (quota / privacy mode). */
export function saveQrisImage(tenantId: string, imageUrl: string | null): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const clean = imageUrl?.trim();
    if (clean) window.localStorage.setItem(KEY_PREFIX + tenantId, clean);
    else window.localStorage.removeItem(KEY_PREFIX + tenantId);
    return true;
  } catch {
    return false;
  }
}

/** Only http(s) links or inline image data are accepted as a QRIS image. */
export function isAcceptableQrisImage(value: string): boolean {
  const v = value.trim();
  return /^https?:\/\//i.test(v) || /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,/i.test(v);
}
