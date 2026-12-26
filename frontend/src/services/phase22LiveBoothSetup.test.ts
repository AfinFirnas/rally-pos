// Phase 22 against a backend: Booth Setup on Profile only uses addresses of the
// brand, never of an event or booth, and shows the backend's refusals.
import { fakeBackend } from '../testing/liveApi';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEMO_SEED_DATA } from '../db/seed';
import { digitalApi } from '../features/digital/digitalApi';
import { fanmeetApi } from '../features/fanmeet/fanmeetApi';
import { BoothSetupPanel } from '../features/sales/components/BoothSetupPanel';
import { tenantApi } from '../features/sales/tenantApi';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { ClientDataset } from '../types/types';
import { ApiHttpError, isRemoteApiConfigured } from './api/http';
import { setAuthToken } from './api/authStorage';

installFakeBrowser();
setAuthToken('live-token');

const BRAND = { ...DEMO_SEED_DATA.tenants[0], id: 'brand-1', brand_name: 'Zero Event Studio' };
const ITEM = { ...DEMO_SEED_DATA.tenant_items[0], id: 'item-1', tenant_id: BRAND.id, item_name: 'Sticker Pack' };
const EMPTY = Object.fromEntries(
  Object.keys(DEMO_SEED_DATA).map((table) => [table, []])
) as unknown as ClientDataset;

test('a tenant with zero events edits everything through /api/tenants/{brand}', async () => {
  assert.equal(isRemoteApiConfigured, true);
  const usage = { used_bytes: 0, quota_bytes: 1, max_photo_bytes: 1, max_photos_per_album: 60 };
  const album = { id: 'album-1', title: 'Pack', cover_preview_url: null };
  const calls = fakeBackend(({ path }) => {
    if (path.includes('/items')) return { body: { item: ITEM } };
    if (path.includes('/supporters')) return { body: { supporter_board_visibility: 'top3' } };
    if (path.endsWith('/albums')) return { body: { usage, album, albums: [album], photos: [] } };
    return { body: { tenant: BRAND } };
  });

  await tenantApi.createBoothItem(BRAND.id, { item_name: 'Sticker Pack', price_idr: 1_500_000 });
  await tenantApi.updateBoothItem(BRAND.id, ITEM.id, { price_idr: 20_000 });
  await tenantApi.deleteBoothItem(BRAND.id, ITEM.id);
  assert.equal((await tenantApi.updateBrandProfile(BRAND.id, { description: 'Prints' })).tenant.id, BRAND.id);
  await fanmeetApi.getBrandFanmeetSettings(BRAND.id);
  await fanmeetApi.updateBrandFanmeetSettings(BRAND.id, { supporter_board_visibility: 'top3' });
  await digitalApi.getBoothAlbums(BRAND.id);
  await digitalApi.createAlbum(BRAND.id, { title: 'Pack', description: '' });

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.path}`),
    [
      'POST /api/tenants/brand-1/items',
      'PATCH /api/tenants/brand-1/items/item-1',
      'DELETE /api/tenants/brand-1/items/item-1',
      'PATCH /api/tenants/brand-1',
      'GET /api/tenants/brand-1/supporters/settings',
      'PATCH /api/tenants/brand-1/supporters/settings',
      'GET /api/tenants/brand-1/albums',
      'POST /api/tenants/brand-1/albums',
    ]
  );
  assert.deepEqual(calls[3].body, { description: 'Prints' });
  assert.ok(calls.every((c) => c.authorization === 'Bearer live-token'));
});

test('the setup form renders from a dataset without a single event', () => {
  const html = renderToStaticMarkup(
    createElement(BoothSetupPanel, {
      brand: BRAND,
      dataset: { ...EMPTY, tenants: [BRAND], tenant_items: [ITEM] },
      onDatasetChange: () => undefined,
    })
  );
  assert.match(html, /value="Zero Event Studio"/);
  assert.match(html, /Sticker Pack/);
});

test('a refusal of the backend reaches the form; it never falls back to Demo Mode', async () => {
  fakeBackend(() => ({ status: 403, body: { error: 'You do not have permission to manage this brand.' } }));
  const refused = (err: unknown) =>
    err instanceof ApiHttpError && err.status === 403 && /permission to manage this brand/.test(err.message);
  await assert.rejects(tenantApi.updateBrandProfile(BRAND.id, { description: 'x' }), refused);
  await assert.rejects(fanmeetApi.getBrandFanmeetSettings(BRAND.id), refused);
  await assert.rejects(digitalApi.getBoothAlbums(BRAND.id), refused);
});
