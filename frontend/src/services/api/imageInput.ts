import { isAcceptableSquareImageUrl } from '../../lib/squareImage';
import { ApiHttpError } from './http';

const INVALID_IMAGE_MESSAGE =
  'Image must be a PNG, JPEG or WebP upload. Links to other sites are not supported.';

/** Trim an avatar / item image; '' and null mean "remove". Throws on invalid values. */
export function cleanImageUrl(value: string | null): string | null {
  const v = value?.trim() ?? '';
  if (!v) return null;
  if (!isAcceptableSquareImageUrl(v)) throw new ApiHttpError(INVALID_IMAGE_MESSAGE, 422);
  return v;
}
