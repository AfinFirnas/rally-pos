// Phase 26 in Demo Mode: where an event's banner shows, what replaces it when
// it is missing or broken, and uploading, replacing and removing it.
// Twin of backend/tests/test_phase26_event_banner_db.py.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider } from '../context/AppContext';
import { EVENT_IDS, USER_IDS } from '../db/seed';
import { digitalApi } from '../features/digital/digitalApi';
import { StorageOverviewView } from '../features/digital/organizer/OrganizerStoragePanel';
import { EditEventForm } from '../features/events/components/EditEventModal';
import { BannerPicture, EventBannerPreview } from '../features/events/components/EventBanner';
import { EventBannerField } from '../features/events/components/EventBannerField';
import {
  BANNER_HINT,
  BANNER_TOO_LARGE_MESSAGE,
  BANNER_TYPE_MESSAGE,
  BANNER_UNREADABLE_MESSAGE,
  checkBannerFile,
  MAX_BANNER_BYTES,
} from '../features/events/eventBanner';
import { eventDraft } from '../features/events/eventEdit';
import { organizerApi } from '../features/events/organizerApi';
import { EventsDirectoryPage } from '../features/events/pages/EventsDirectoryPage';
import { LiveEventsList } from '../features/landing/pages/LandingPage';
import { localPublicEvents, type PublicEvent } from '../features/landing/publicEvents';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { Event } from '../types/types';
import { apiClient, loadLocalDataset, setLocalSessionUserId } from './apiClient';

const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

installFakeBrowser();

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const BANNER = 'data:image/webp;base64,QkFOTkVS';
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];

const file = (bytes: readonly number[], name = 'poster.png', type = 'image/png') =>
  new File([new Uint8Array(bytes)], name, { type });

const render = (element: ReactElement, at = '/') =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [at] }, createElement(AppProvider, null, element))
  );
const images = (html: string) => html.match(/<img[^>]*>/g) ?? [];
const stamps = (html: string) => html.match(/event-spotlight-stamp/g)?.length ?? 0;
const storedEvent = (): Event => loadLocalDataset().events.find((e) => e.id === EVENT)!;

const publicEvent = (id: string, changes: Partial<PublicEvent> = {}): PublicEvent => ({
  id,
  name: `Convention ${id}`,
  description: '',
  date: null,
  end_date: null,
  time: null,
  location: null,
  status: 'active',
  booth_count: 0,
  ticketing_label: null,
  banner_url: null,
  ...changes,
});
const liveEvents = (...events: PublicEvent[]) => render(createElement(LiveEventsList, { events, signedIn: false }));

/** A canvas and an image decoder: `encoded` is what the canvas gives back. */
function fakeCanvas(picture: { width: number; height: number } | null, encoded = BANNER) {
  const drawn: { width: number; height: number }[] = [];
  const globals = globalThis as Record<string, unknown>;
  globals.document = {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: () => drawn.push({ width: canvas.width, height: canvas.height }) }),
        toDataURL: () => encoded,
      };
      return canvas;
    },
  };
  globals.Image = class {
    onload?: () => void;
    onerror?: () => void;
    naturalWidth = picture?.width;
    naturalHeight = picture?.height;
    set src(_: string) {
      queueMicrotask(() => (picture ? this.onload?.() : this.onerror?.()));
    }
  };
  return drawn;
}

beforeEach(() => {
  apiClient.resetLocalState();
  setLocalSessionUserId(USER_IDS.ADMIN);
  delete (globalThis as Record<string, unknown>).document;
});

// ---------------------------------------------------------------------------
// 1. Showing it
// ---------------------------------------------------------------------------
test('the spotlight shows the banner instead of the drawn artwork, at once', () => {
  const drawn = liveEvents(publicEvent('a'));
  assert.deepEqual(images(drawn), []);
  assert.equal(stamps(drawn), 4);

  const html = liveEvents(publicEvent('a', { banner_url: BANNER }));
  const [img, ...others] = images(html);
  assert.equal(others.length, 0);
  assert.equal(stamps(html), 0);
  assert.ok(img.includes(`src="${BANNER}"`));
  assert.match(img, /alt="Convention a"/);
  assert.match(img, /loading="eager"/);
  for (const name of ['h-full', 'w-full', 'object-cover', 'object-center']) assert.ok(img.includes(name), name);
});

test('LIVE NOW stands on a dark shade, and every word over a banner on a dark chip', () => {
  const live = liveEvents(publicEvent('a', { banner_url: BANNER }));
  assert.match(live, /<img[^>]*><span class="event-banner-shade[^"]*top-0[^>]*><\/span><span class="event-spotlight-chip.*LIVE NOW/);
  assert.equal(live.match(/event-banner-shade/g)?.length, 1);
  assert.doesNotMatch(liveEvents(publicEvent('a')), /event-banner-shade/);

  const soon = liveEvents(publicEvent('a', { banner_url: BANNER, date: '2099-05-01' }));
  assert.match(soon, /role="timer"/);
  assert.match(soon, /class="event-spotlight-chip[^>]*>Starts in</);
  assert.equal(soon.match(/event-spotlight-chip/g)?.length, 6);

  // White text on the chip alone, over a white poster: at least 4.5:1.
  const css = readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');
  const alpha = Number(/event-banner-shade ~ \* \.event-spotlight-chip \{\s*background-color: rgb\(0 0 0 \/ ([\d.]+)\)/.exec(css)?.[1]);
  const luminance = (((1 - alpha) + 0.055) / 1.055) ** 2.4;
  assert.ok(1.05 / (luminance + 0.05) >= 4.5, `chip opacity ${alpha}`);
});

test('grid cards show each event its own banner or the drawn artwork', () => {
  const html = liveEvents(
    publicEvent('a', { banner_url: BANNER }),
    publicEvent('b'),
    publicEvent('c', { date: '2099-05-01' })
  );
  assert.equal(images(html).length, 1);
  assert.match(images(html)[0], /loading="lazy"/);
  assert.equal(stamps(html), 8);
  assert.equal(html.match(/LIVE NOW/g)?.length, 2);
  assert.match(html, /Upcoming/);
  assert.doesNotMatch(html, /role="timer"/);
});

test('the events directory shows banners on live and past events', async () => {
  fakeCanvas({ width: 1600, height: 900 });
  const past = loadLocalDataset().events.find((e) => e.status === 'archived')!;
  await organizerApi.uploadEventBanner(EVENT, file(PNG));
  await organizerApi.uploadEventBanner(past.id, file(PNG));
  delete (globalThis as Record<string, unknown>).document;
  const html = render(createElement(EventsDirectoryPage), '/events');
  assert.equal(images(html).filter((img) => img.includes(BANNER)).length, 2);
  assert.match(html, /Past Event/);
});

test('a banner that does not load gives way to the drawn artwork', () => {
  const event = { name: 'Convention a', banner_url: '/api/events/a/banner/1.webp' };
  const failed: string[] = [];
  const fallback = createElement('i', null, 'drawn');
  const picture = (failedUrl: string | null, banner = event) =>
    BannerPicture({ event: banner, failedUrl, onFail: (url) => failed.push(url), fallback, shade: 'shade' }) as ReactElement;

  const shown = picture(null);
  const img = [(shown.props as { children: ReactNode[] }).children].flat().find((c) => isValidElement(c) && c.type === 'img');
  (img as ReactElement<{ onError: () => void }>).props.onError();
  assert.deepEqual(failed, [event.banner_url]);

  assert.match(renderToStaticMarkup(shown), /<img.*shade/);
  assert.equal(renderToStaticMarkup(picture(failed[0])), '<i>drawn</i>');
  // A new upload gets a new address and another try.
  assert.match(renderToStaticMarkup(picture(failed[0], { ...event, banner_url: '/api/events/a/banner/2.webp' })), /<img/);
});

test('the organizer list has a thumbnail in either case', () => {
  const thumbnail = (banner_url: string | null) =>
    renderToStaticMarkup(createElement(EventBannerPreview, { event: { name: 'A', banner_url }, thumbnail: true, className: 'w-28' }));
  assert.match(thumbnail(null), /^<div class="event-spotlight-banner[^>]*><\/div>$/);
  assert.match(thumbnail(BANNER), /<img/);
});

// ---------------------------------------------------------------------------
// 2. The Event Banner section
// ---------------------------------------------------------------------------
const field = (props: Partial<Parameters<typeof EventBannerField>[0]> = {}) =>
  createElement(EventBannerField, {
    event: { name: 'A', banner_url: null },
    onPick: () => {},
    onRemove: () => {},
    note: 'Saved right away.',
    ...props,
  });
const withBanner = { event: { name: 'A', banner_url: BANNER } };

test('Edit Event offers to upload, then to replace or remove', () => {
  const event = storedEvent();
  const form = (banner: ReactNode) =>
    renderToStaticMarkup(
      createElement(EditEventForm, {
        event, draft: eventDraft(event), onChange: () => {}, formId: 'f', onSubmit: () => {}, banner,
      })
    );
  const empty = form(field());
  assert.match(empty, /Event Banner/);
  assert.match(empty, /Upload Banner/);
  assert.doesNotMatch(empty, /Replace Banner|Remove Banner|<img/);
  assert.match(empty, /accept="image\/jpeg,image\/png,image\/webp"/);
  assert.ok(empty.includes(BANNER_HINT.replace(/&/g, '&amp;')));
  assert.equal(stamps(empty), 4);

  const set = form(field(withBanner));
  assert.match(set, /Replace Banner/);
  assert.match(set, /Remove Banner/);
  assert.doesNotMatch(set, /Upload Banner/);
  assert.ok(images(set)[0].includes(BANNER));
});

test('it is locked while uploading and says what went wrong', () => {
  const buttons = (html: string) => html.match(/<button[^>]*>/g) ?? [];
  const busy = renderToStaticMarkup(field({ ...withBanner, busy: 'uploading' }));
  assert.match(busy, /role="status"[^>]*>.*Uploading…/);
  assert.equal(buttons(busy).length, 2);
  for (const button of buttons(busy)) assert.match(button, /disabled=""/);
  assert.match(renderToStaticMarkup(field({ ...withBanner, busy: 'removing' })), /Removing…/);
  for (const button of buttons(renderToStaticMarkup(field(withBanner)))) assert.doesNotMatch(button, /disabled=""/);
  assert.match(
    renderToStaticMarkup(field({ error: BANNER_TOO_LARGE_MESSAGE })),
    /role="alert"[^>]*>Banner images can be up to 8 MB\./
  );
});

test('files are checked before they are sent', async () => {
  for (const [bytes, name, type] of [
    [PNG, 'a.png', 'image/png'],
    [JPEG, 'a.jpg', 'image/jpeg'],
    [WEBP, 'a.webp', 'image/webp'],
    [JPEG, 'a.jpeg', ''],
  ] as const) {
    await checkBannerFile(file(bytes, name, type));
  }
  const refused = (f: File, message: string) => assert.rejects(checkBannerFile(f), { message });
  await refused(file([60, 115], 'a.svg', 'image/svg+xml'), BANNER_TYPE_MESSAGE);
  await refused(file([71, 73, 70], 'a.gif', 'image/gif'), BANNER_TYPE_MESSAGE);
  await refused(file([60, 104, 116, 109, 108], 'a.png'), BANNER_UNREADABLE_MESSAGE);
  await refused(file([], 'a.png'), BANNER_UNREADABLE_MESSAGE);

  const sized = (size: number) => new File([new Uint8Array(PNG), new Uint8Array(size - PNG.length)], 'a.png', { type: 'image/png' });
  await checkBannerFile(sized(MAX_BANNER_BYTES));
  await refused(sized(MAX_BANNER_BYTES + 1), BANNER_TOO_LARGE_MESSAGE);
});

// ---------------------------------------------------------------------------
// 3. Demo Mode
// ---------------------------------------------------------------------------
test('upload, replace and remove work without a backend', async () => {
  const landing = () => localPublicEvents(loadLocalDataset()).events.find((e) => e.id === EVENT)!.banner_url;
  assert.equal(landing(), null);
  const before = storedEvent();

  const drawn = fakeCanvas({ width: 3200, height: 1800 });
  assert.equal(await organizerApi.uploadEventBanner(EVENT, file(PNG)), BANNER);
  assert.deepEqual(drawn, [{ width: 1280, height: 720 }]);
  assert.equal(landing(), BANNER);
  assert.deepEqual({ ...storedEvent(), banner_url: undefined, updated_at: '' }, { ...before, banner_url: undefined, updated_at: '' });

  fakeCanvas({ width: 800, height: 450 }, `${BANNER}Mg==`);
  await organizerApi.uploadEventBanner(EVENT, file(JPEG, 'b.jpg', 'image/jpeg'));
  assert.equal(landing(), `${BANNER}Mg==`);
  // Edit Event keeps it.
  assert.equal((await organizerApi.updateEventDetails(EVENT, { name: 'Renamed' })).event.banner_url, `${BANNER}Mg==`);

  await organizerApi.removeEventBanner(EVENT);
  assert.equal(landing(), null);
  await assert.rejects(organizerApi.removeEventBanner('nope'), /not found/i);
});

test('a refused file leaves the banner as it is', async () => {
  fakeCanvas({ width: 1600, height: 900 });
  await organizerApi.uploadEventBanner(EVENT, file(PNG));
  await assert.rejects(organizerApi.uploadEventBanner(EVENT, file([1, 2, 3])), { message: BANNER_UNREADABLE_MESSAGE });
  fakeCanvas(null);
  await assert.rejects(organizerApi.uploadEventBanner(EVENT, file(PNG)), { message: BANNER_UNREADABLE_MESSAGE });
  fakeCanvas({ width: 1600, height: 900 }, `data:image/webp;base64,${'A'.repeat(500_000)}`);
  await assert.rejects(organizerApi.uploadEventBanner(EVENT, file(PNG)), /compress/);
  assert.equal(storedEvent().banner_url, BANNER);
});

test('the Storage tab counts banners, but charges no booth', async () => {
  const before = await digitalApi.getStorageOverview();
  assert.equal(before.event_banner_count, 0);
  const view = (overview: typeof before) =>
    renderToStaticMarkup(createElement(StorageOverviewView, { overview, onSaveQuota: async () => undefined }));
  assert.doesNotMatch(view(before), /event banner/);

  fakeCanvas({ width: 1600, height: 900 });
  await organizerApi.uploadEventBanner(EVENT, file(PNG));
  const after = await digitalApi.getStorageOverview();
  assert.deepEqual([after.event_banner_count, after.event_banner_bytes], [1, 6]);
  assert.equal(after.used_bytes, before.used_bytes + 6);
  assert.deepEqual(after.brands, before.brands);
  assert.ok(after.brands.length > 0);
  assert.match(view(after), /1 event banner /);
  // An API from before Phase 26 says nothing about banners.
  assert.doesNotMatch(view({ ...after, event_banner_count: undefined, event_banner_bytes: undefined }), /event banner/);
});
