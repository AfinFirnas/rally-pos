/**
 * Tenant brand, booth profile and the brand's reusable menu. Each call has a
 * Demo Mode fallback that mirrors backend/app/sales/routes/{brands,booths}.py.
 */
import { upsertById } from '../../lib/booths';
import { normalizeQrisInput, parseQris } from './qris';
import { resolveCurrentLocalUserId } from '../../services/api/authStorage';
import { ApiHttpError, requestWithFallback } from '../../services/api/http';
import { cleanImageUrl } from '../../services/api/imageInput';
import { createUuid, hydrateUser, mutateLocalDataset } from '../../services/api/localStore';
import { boothNumberTakenMessage } from '../events/eventContracts';
import { demoItemType } from '../digital/demoPacks';
import { BUYER, grantRole, MERCHANT, toUserRecord } from '../identity/roles';
import { assertValidStock } from './demoSales';
import {
  normalizeSocialHandle,
  type BoothEnvelope,
  type CreateTenantProfileRequest,
  type TenantProfileResponse,
  type UpdateBoothProfileRequest,
} from './salesContracts';
import type {
  DemoSeedDataset,
  ItemType,
  Tenant,
  TenantEvent,
  TenantItem,
  UserRecord,
  UserTypeCode,
} from '../../types/types';

export const tenantApi = {
  /**
   * Phase 11: create the caller's reusable Tenant brand without joining an
   * event. Grants the merchant role (Visitor / Tenant switcher) and switches
   * the user to Tenant mode, exactly like POST /api/tenants.
   */
  async createTenantProfile(
    payload: CreateTenantProfileRequest,
    userId?: string
  ): Promise<TenantProfileResponse> {
    const body: CreateTenantProfileRequest = {
      brand_name: payload.brand_name.split(/\s+/).filter(Boolean).join(' '),
      description: payload.description?.trim() || undefined,
      qris_payload: payload.qris_payload ? normalizeQrisInput(payload.qris_payload) || undefined : undefined,
      social_handle: payload.social_handle?.trim() || undefined,
    };

    return requestWithFallback<TenantProfileResponse>(
      '/api/tenants',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          const currentUser = prev.users.find((u) => u.id === resolveCurrentLocalUserId(userId));
          if (!currentUser) throw new ApiHttpError('Please sign in first.', 401);

          const brandName = body.brand_name;
          if (brandName.length < 2) {
            throw new ApiHttpError('Brand / Booth name must be at least 2 characters.', 422);
          }
          if (brandName.length > 100) {
            throw new ApiHttpError('Brand / Booth name must be at most 100 characters.', 422);
          }
          let qrisPayload: string | null = null;
          if (body.qris_payload) {
            const parsed = parseQris(body.qris_payload);
            if (!parsed.ok) throw new ApiHttpError(parsed.error, 422);
            qrisPayload = body.qris_payload;
          }
          const socialHandle = normalizeSocialHandle(body.social_handle);
          if (
            prev.tenants.some(
              (t) =>
                t.owner_user_id === currentUser.id &&
                t.brand_name.trim().toLowerCase() === brandName.toLowerCase()
            )
          ) {
            throw new ApiHttpError('You already have a Tenant brand with this name.', 409);
          }

          const nowIso = new Date().toISOString();
          const brand: Tenant = {
            id: createUuid(),
            owner_user_id: currentUser.id,
            brand_name: brandName,
            description: body.description || 'Independent creator booth.',
            default_stamp_image_url: null,
            qris_payload: qrisPayload,
            social_handle: socialHandle,
            created_at: nowIso,
            updated_at: nowIso,
          };
          const grant = (assignments: DemoSeedDataset['user_role_assignments'], role: UserTypeCode) =>
            grantRole(assignments, {
              userId: currentUser.id,
              role,
              eventId: null,
              createdAt: nowIso,
              createId: createUuid,
            });
          const nextAssignments = grant(grant(prev.user_role_assignments, BUYER), MERCHANT);
          const updatedUser: UserRecord = {
            ...toUserRecord(currentUser),
            active_view_mode: 'merchant',
            updated_at: nowIso,
          };
          const next: DemoSeedDataset = {
            ...prev,
            tenants: [...prev.tenants, brand],
            users: prev.users.map((u) => (u.id === currentUser.id ? updatedUser : u)),
            user_role_assignments: nextAssignments,
          };
          return { next, result: { user: hydrateUser(next, updatedUser), tenant: brand } };
        })
    );
  },

  /**
   * Partial booth update. Brand-level fields (brand_name, description,
   * default_stamp_image_url) apply to every event; booth_number and
   * stamp_image_url (per-event override, null clears) apply to this booth only.
   */
  async updateBoothProfile(
    tenantEventId: string,
    payload: UpdateBoothProfileRequest
  ): Promise<BoothEnvelope> {
    return requestWithFallback<BoothEnvelope>(
      `/api/booths/${encodeURIComponent(tenantEventId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
      () =>
        mutateLocalDataset((prev) => {
          const nowIso = new Date().toISOString();
          const booth = prev.tenant_events.find((te) => te.id === tenantEventId);
          const brand = booth ? prev.tenants.find((t) => t.id === booth.tenant_id) : null;
          if (!booth || !brand) throw new ApiHttpError('Booth not found.', 404);

          const boothNumber = payload.booth_number?.trim().toUpperCase();
          if (
            boothNumber &&
            prev.tenant_events.some(
              (te) =>
                te.event_id === booth.event_id &&
                te.id !== booth.id &&
                te.booth_number.toUpperCase() === boothNumber
            )
          ) {
            throw new ApiHttpError(boothNumberTakenMessage(boothNumber), 409);
          }
          const brandName = payload.brand_name?.trim();
          if (
            brandName &&
            prev.tenants.some(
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

          const socialHandle =
            payload.social_handle !== undefined
              ? normalizeSocialHandle(payload.social_handle)
              : brand.social_handle ?? null;

          const updatedBrand: Tenant = {
            ...brand,
            qris_payload: qrisPayload,
            social_handle: socialHandle,
            brand_name: brandName ?? brand.brand_name,
            description: payload.description?.trim() ?? brand.description,
            default_stamp_image_url:
              payload.default_stamp_image_url !== undefined
                ? payload.default_stamp_image_url?.trim() || null
                : brand.default_stamp_image_url,
            updated_at: nowIso,
          };
          const updatedBooth: TenantEvent = {
            ...booth,
            booth_number: boothNumber ?? booth.booth_number,
            stamp_image_url:
              payload.stamp_image_url !== undefined
                ? payload.stamp_image_url?.trim() || null
                : booth.stamp_image_url,
            updated_at: nowIso,
          };
          return {
            next: {
              ...prev,
              tenants: upsertById(prev.tenants, updatedBrand),
              tenant_events: upsertById(prev.tenant_events, updatedBooth),
            },
            result: { tenant: updatedBrand, tenant_event: updatedBooth },
          };
        })
    );
  },

  // Global brand menu (tenant_items keyed by tenants.id, shared by every event booth)
  async createBoothItem(
    tenantId: string,
    payload: {
      item_name: string;
      price_idr: number;
      sort_order?: number;
      is_active?: boolean;
      /** Phase 6: optional 1:1 tile photo. */
      image_url?: string | null;
      /** Phase 13: null / omitted = unlimited, 0 = Sold Out. */
      stock_qty?: number | null;
      /** Phase 17b: digital and bundle items need the photo pack they unlock. */
      item_type?: ItemType;
      digital_album_id?: string | null;
    }
  ): Promise<{ item: TenantItem }> {
    assertValidStock(payload.stock_qty);
    const imageUrl = payload.image_url ? cleanImageUrl(payload.image_url) : null;
    const body = { ...payload, image_url: undefined, ...(imageUrl ? { image_url: imageUrl } : {}) };
    return requestWithFallback<{ item: TenantItem }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          const nextSort =
            payload.sort_order ??
            prev.tenant_items
              .filter((i) => i.tenant_id === tenantId)
              .reduce((max, i) => Math.max(max, i.sort_order), 0) + 1;

          const item: TenantItem = {
            id: createUuid(),
            tenant_id: tenantId,
            item_name: payload.item_name,
            price_idr: payload.price_idr,
            sort_order: nextSort,
            is_active: payload.is_active ?? true,
            image_url: imageUrl,
            stock_qty: payload.stock_qty ?? null,
            ...demoItemType(prev, tenantId, payload),
            created_at: new Date().toISOString(),
          };
          return {
            next: { ...prev, tenant_items: [...prev.tenant_items, item] },
            result: { item },
          };
        })
    );
  },

  /** Editing a menu price never changes past receipts (transaction items are snapshots). */
  async updateBoothItem(
    tenantId: string,
    itemId: string,
    payload: {
      item_name?: string;
      price_idr?: number;
      is_active?: boolean;
      sort_order?: number;
      /** Phase 6: new 1:1 tile photo, or null to remove it. Omitted = unchanged. */
      image_url?: string | null;
      /** Phase 13: a count sets / restocks, null = unlimited, omitted = unchanged. */
      stock_qty?: number | null;
      /** Phase 17b: 'physical' detaches the photo pack. */
      item_type?: ItemType;
      digital_album_id?: string | null;
    }
  ): Promise<{ item: TenantItem }> {
    assertValidStock(payload.stock_qty);
    const body =
      payload.image_url === undefined
        ? payload
        : { ...payload, image_url: cleanImageUrl(payload.image_url) };
    return requestWithFallback<{ item: TenantItem }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      },
      () =>
        mutateLocalDataset((prev) => {
          let updated: TenantItem | null = null;
          const tenant_items = prev.tenant_items.map((i) => {
            if (i.id !== itemId || i.tenant_id !== tenantId) return i;
            updated = {
              ...i,
              ...body,
              ...demoItemType(prev, tenantId, payload, i),
            };
            return updated;
          });
          if (!updated) throw new Error('Catalog item not found.');
          return { next: { ...prev, tenant_items }, result: { item: updated } };
        })
    );
  },

  async deleteBoothItem(
    tenantId: string,
    itemId: string
  ): Promise<{ ok: boolean; id: string }> {
    return requestWithFallback<{ ok: boolean; id: string }>(
      `/api/tenants/${encodeURIComponent(tenantId)}/items/${encodeURIComponent(itemId)}`,
      { method: 'DELETE' },
      () =>
        mutateLocalDataset((prev) => ({
          next: {
            ...prev,
            tenant_items: prev.tenant_items.filter((i) => i.id !== itemId),
            // Receipt snapshots stay; only their link to the deleted item is cleared.
            transactions: prev.transactions.map((tx) =>
              tx.items.some((line) => line.tenant_item_id === itemId)
                ? {
                    ...tx,
                    items: tx.items.map((line) =>
                      line.tenant_item_id === itemId
                        ? { ...line, tenant_item_id: null }
                        : line
                    ),
                  }
                : tx
            ),
          },
          result: { ok: true, id: itemId },
        }))
    );
  },
};
