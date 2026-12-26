/** Demo Mode mirror of backend/app/sales/{access,brand_profile}.py: one's own brand, with or without a booth. */
import { ApiHttpError } from '../../services/api/http';
import type { DemoSeedDataset, Tenant } from '../../types/types';
import { normalizeQrisInput, parseQris } from './qris';
import { normalizeSocialHandle, type UpdateBrandProfileRequest } from './salesContracts';

export const BRAND_NOT_FOUND_MESSAGE = 'Brand not found.';
export const NOT_BRAND_MANAGER_MESSAGE = 'You do not have permission to manage this brand.';

/** Strictly the owner: organizers cannot edit somebody's brand either. */
export function requireOwnBrand(ds: DemoSeedDataset, tenantId: string, userId: string): Tenant {
  const brand = ds.tenants.find((t) => t.id === tenantId);
  if (!brand) throw new ApiHttpError(BRAND_NOT_FOUND_MESSAGE, 404);
  if (brand.owner_user_id !== userId) throw new ApiHttpError(NOT_BRAND_MANAGER_MESSAGE, 403);
  return brand;
}

/** The brand with the sent fields changed, or the same 409 / 422 as the backend. */
export function demoEditedBrand(
  ds: DemoSeedDataset,
  brand: Tenant,
  payload: UpdateBrandProfileRequest,
  nowIso: string
): Tenant {
  const brandName = payload.brand_name?.trim();
  if (
    brandName &&
    ds.tenants.some(
      (t) =>
        t.owner_user_id === brand.owner_user_id &&
        t.id !== brand.id &&
        t.brand_name.trim().toLowerCase() === brandName.toLowerCase()
    )
  ) {
    throw new ApiHttpError('You already have another brand with this name.', 409);
  }

  let qrisPayload = brand.qris_payload ?? null;
  if (payload.qris_payload !== undefined) {
    const raw = normalizeQrisInput(payload.qris_payload ?? '');
    if (raw) {
      const parsed = parseQris(raw);
      if (!parsed.ok) throw new ApiHttpError(parsed.error, 422);
    }
    qrisPayload = raw || null;
  }

  return {
    ...brand,
    qris_payload: qrisPayload,
    social_handle:
      payload.social_handle !== undefined
        ? normalizeSocialHandle(payload.social_handle)
        : brand.social_handle ?? null,
    brand_name: brandName ?? brand.brand_name,
    description: payload.description?.trim() ?? brand.description,
    default_stamp_image_url:
      payload.default_stamp_image_url !== undefined
        ? payload.default_stamp_image_url?.trim() || null
        : brand.default_stamp_image_url,
    updated_at: nowIso,
  };
}
