// Phase 26 against a backend: what an upload sends, and that a lost connection
// never pretends to have saved a banner.
import { fakeBackend, LIVE_API_URL } from '../testing/liveApi';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEMO_SEED_DATA } from '../db/seed';
import { EventBannerPreview } from '../features/events/components/EventBanner';
import { organizerApi } from '../features/events/organizerApi';
import { installFakeBrowser } from '../testing/fakeBrowser';
import { setAuthToken } from './api/authStorage';
import { OFFLINE_MESSAGE } from './api/http';
import { loadLocalDataset } from './apiClient';

installFakeBrowser();
setAuthToken('live-token');

const EVENT = DEMO_SEED_DATA.events[0];
const URL_PATH = `/api/events/${EVENT.id}/banner/0b7c5f0e-6a51-4f63-9c1c-1c7c5a3e9f10.webp`;
const poster = () => new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'poster.jpg', { type: 'image/jpeg' });

test('an upload is one form with the untouched file', async () => {
  const calls = fakeBackend(() => ({ body: { event: { ...EVENT, banner_url: URL_PATH } } }));
  assert.equal(await organizerApi.uploadEventBanner(EVENT.id, poster()), URL_PATH);
  assert.equal(calls.length, 1);
  const [{ method, path, authorization, contentType, body }] = calls;
  assert.deepEqual([method, path, authorization], ['POST', `/api/events/${EVENT.id}/banner`, 'Bearer live-token']);
  // The browser adds the type itself: only it knows the boundary.
  assert.equal(contentType, null);
  const sent = (body as FormData).get('file') as File;
  assert.deepEqual([sent.name, sent.type, sent.size], ['poster.jpg', 'image/jpeg', 4]);
});

test('removing is one DELETE, and other calls still send JSON', async () => {
  const calls = fakeBackend(() => ({ body: { event: { ...EVENT, banner_url: null } } }));
  await organizerApi.removeEventBanner(EVENT.id);
  await organizerApi.updateEventDetails(EVENT.id, { name: 'New' });
  assert.deepEqual([calls[0].method, calls[0].path], ['DELETE', `/api/events/${EVENT.id}/banner`]);
  assert.equal(calls[1].contentType, 'application/json');
});

test('a banner loads from the API, wherever the app is hosted', () => {
  const html = (banner_url: string) =>
    renderToStaticMarkup(createElement(EventBannerPreview, { event: { name: 'A', banner_url }, className: '' }));
  assert.ok(html(URL_PATH).includes(`src="${LIVE_API_URL}${URL_PATH}"`));
  assert.ok(html('blob:https://app.test/1').includes('src="blob:https://app.test/1"'));
});

test("the server's refusals are shown", async () => {
  for (const [status, error] of [
    [400, 'This file could not be opened as a JPG, PNG or WebP image.'],
    [413, 'Banner images can be up to 8 MB.'],
    [403, 'Organizer role required.'],
  ] as const) {
    fakeBackend(() => ({ status, body: { error, message: error } }));
    await assert.rejects(organizerApi.uploadEventBanner(EVENT.id, poster()), { status, message: error });
  }
});

test('without a connection nothing is saved in Demo Mode', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(organizerApi.uploadEventBanner(EVENT.id, poster()), { status: 503, message: OFFLINE_MESSAGE });
  await assert.rejects(organizerApi.removeEventBanner(EVENT.id), { status: 503, message: OFFLINE_MESSAGE });
  assert.equal(loadLocalDataset().events.find((e) => e.id === EVENT.id)?.banner_url, undefined);
});
