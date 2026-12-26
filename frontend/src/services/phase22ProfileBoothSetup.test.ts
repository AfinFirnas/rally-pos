// Phase 22: "Profile" in the account menu, Booth Setup on the Profile page
// without any event, and Rp fields that fit a phone. Demo Mode; the same calls
// against a backend are in phase22LiveBoothSetup.test.ts.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { AppProvider } from '../context/AppContext';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { digitalApi } from '../features/digital/digitalApi';
import { fanmeetApi } from '../features/fanmeet/fanmeetApi';
import { FanmeetSettingsPanel } from '../features/fanmeet/components/FanmeetSettingsPanel';
import { AccountNavigation } from '../features/identity/components/AccountMenu';
import { BoothSetupPanel } from '../features/sales/components/BoothSetupPanel';
import { demoFanmeetSettings } from '../features/sales/demoSupporters';
import { tenantApi } from '../features/sales/tenantApi';
import { findBoothById } from '../lib/booths';
import { GlobalProfilePage } from '../pages/GlobalProfilePage';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { ClientDataset, DemoSeedDataset } from '../types/types';
import { ApiHttpError, loadLocalDataset, saveLocalDataset } from './apiClient';
import { setLocalSessionUserId } from './api/authStorage';
import { cloneSeedDataset } from './api/localStore';

const browser = installFakeBrowser();

// React's server renderer warns about layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const KITSUNE = DEMO_SEED_DATA.tenants.find((t) => t.brand_name === 'Kitsune Ink Studio')!;
const NEKO = DEMO_SEED_DATA.tenants.find((t) => t.owner_user_id !== KITSUNE.owner_user_id)!;
const VISITOR = USER_IDS.BUYER_01;

/** A brand-new installation: accounts and brands, but nobody created an event yet. */
const withoutEvents = (): DemoSeedDataset => ({
  ...cloneSeedDataset(),
  events: [],
  tenant_events: [],
  event_participants: [],
  transactions: [],
  stamps: [],
});

beforeEach(() => {
  browser.storage.clear();
  browser.reopen();
  saveLocalDataset(withoutEvents());
  setLocalSessionUserId(KITSUNE.owner_user_id);
});

const httpError = (status: number) => (err: unknown) => err instanceof ApiHttpError && err.status === status;
const render = (element: ReactElement, path = '/profile') =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [path] }, createElement(AppProvider, null, element))
  );
const profile = (userId: string, path?: string) => {
  setLocalSessionUserId(userId);
  return render(createElement(GlobalProfilePage), path);
};
const brandNow = () => loadLocalDataset().tenants.find((t) => t.id === KITSUNE.id)!;
const setupPanel = (atEvent = false) => {
  const dataset = loadLocalDataset() as unknown as ClientDataset;
  const booth = findBoothById(dataset, TENANT_EVENT_IDS.T01);
  return renderToStaticMarkup(
    createElement(BoothSetupPanel, {
      brand: brandNow(),
      dataset,
      onDatasetChange: () => undefined,
      ...(atEvent && booth
        ? { atEvent: { booth, event: dataset.events.find((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO)! } }
        : {}),
    })
  );
};

/** The opening tag that carries an accessible name. */
const tagOf = (html: string, label: string) => {
  const tag = html.match(new RegExp(`<[a-z]+[^>]*aria-label="${label}"[^>]*>`))?.[0];
  assert.ok(tag, `no "${label}"`);
  return tag;
};
/** The wrapper of an IdrInput: the element right before its "Rp". */
const rpWrapperOf = (html: string, label: string) => {
  const before = html.slice(0, html.indexOf(tagOf(html, label)));
  return before.slice(before.lastIndexOf('<div'));
};

// ---------------------------------------------------------------------------
// Account menu
// ---------------------------------------------------------------------------
test('the account menu says Profile, with a person instead of a trophy', () => {
  const html = renderToStaticMarkup(
    createElement(AccountNavigation, {
      pathname: '/profile',
      merchant: true,
      organizer: false,
      onOpen: () => undefined,
      onRegisterTenant: () => undefined,
    })
  );
  assert.match(html, /<button[^>]*aria-current="page"[^>]*>.*?lucide-user-round.*?<span[^>]*>Profile<\/span>/);
  assert.doesNotMatch(html, /Trophy|lucide-trophy/);
});

test('the Profile page keeps its Earned Badges Trophy Case', () => {
  assert.match(profile(VISITOR), /Earned Badges Trophy Case/);
});

// ---------------------------------------------------------------------------
// Who sees Booth Setup
// ---------------------------------------------------------------------------
test('a tenant opens Booth Setup on Profile with no event at all; it downloads on demand', async () => {
  const overview = profile(KITSUNE.owner_user_id);
  assert.match(overview, /aria-label="Profile sections"/);
  assert.match(overview, />Overview<.*>Booth Setup</);
  assert.doesNotMatch(overview, /Quick-Tap POS Catalog/);

  // The first render only shows the placeholder: the panel is not part of the page.
  const first = profile(KITSUNE.owner_user_id, '/profile?tab=booth-setup');
  assert.doesNotMatch(first, /Quick-Tap POS Catalog/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const html = profile(KITSUNE.owner_user_id, '/profile?tab=booth-setup');
  for (const section of ['Quick-Tap POS Catalog', 'Digital Photo Packs', 'Fanmeet Defaults', 'Booth Profile &amp; 1:1 Stamp']) {
    assert.ok(html.includes(section), section);
  }
  assert.match(html, /Event-specific booth number is configured inside each event/);
  assert.doesNotMatch(html, /setup-booth-num/);
  assert.doesNotMatch(html, /Earned Badges Trophy Case/);
});

test('a visitor has no Booth Setup on Profile, not even through the address', async () => {
  for (const path of ['/profile', '/profile?tab=booth-setup']) {
    profile(VISITOR, path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const html = profile(VISITOR, path);
    assert.doesNotMatch(html, /Booth Setup|Profile sections|Quick-Tap/);
    assert.match(html, /Earned Badges Trophy Case/);
  }
});

test('inside an event the same panel has the booth number, and the fanmeet settings stay on Supporters', () => {
  saveLocalDataset(cloneSeedDataset());
  const html = setupPanel(true);
  assert.match(html, /id="setup-booth-num"[^>]*value="A-01"/);
  assert.doesNotMatch(html, /Event-specific booth number|Fanmeet Defaults/);
});

// ---------------------------------------------------------------------------
// Editing without an event (Demo Mode)
// ---------------------------------------------------------------------------
test('catalog, profile, fanmeet defaults and photo packs are all editable with zero events', async () => {
  const { item } = await tenantApi.createBoothItem(KITSUNE.id, { item_name: 'Deluxe Artbook', price_idr: 1_500_000 });
  await tenantApi.updateBoothItem(KITSUNE.id, item.id, { stock_qty: 3 });
  assert.match(setupPanel(), /Deluxe Artbook/);
  await tenantApi.deleteBoothItem(KITSUNE.id, item.id);
  assert.doesNotMatch(setupPanel(), /Deluxe Artbook/);

  const { tenant } = await tenantApi.updateBrandProfile(KITSUNE.id, { brand_name: ' Fox Den ', description: 'Prints' });
  assert.deepEqual([tenant.brand_name, tenant.description], ['Fox Den', 'Prints']);
  assert.equal(tenant.default_stamp_image_url, KITSUNE.default_stamp_image_url);
  await assert.rejects(tenantApi.updateBrandProfile(KITSUNE.id, { qris_payload: 'nope' }), httpError(422));

  const saved = await fanmeetApi.updateBrandFanmeetSettings(KITSUNE.id, {
    supporter_board_visibility: 'top10',
    fanmeet_goal: { target_idr: 1_500_000, label: 'Group pose' },
    supporter_tiers: [{ name: 'Kit', min_spend_idr: 1_500_000 }],
  });
  assert.deepEqual(await fanmeetApi.getBrandFanmeetSettings(KITSUNE.id), saved);
  assert.equal(brandNow().fanmeet_goal_target_idr, 1_500_000);

  const { album } = await digitalApi.createAlbum(KITSUNE.id, { title: 'No event yet', description: '' });
  assert.ok((await digitalApi.getBoothAlbums(KITSUNE.id)).albums.some((a) => a.id === album.id));
});

test('what a tenant saves on Profile is what the booth shows at an event', async () => {
  saveLocalDataset(cloneSeedDataset());
  await tenantApi.updateBrandProfile(KITSUNE.id, { brand_name: 'Fox Den' });
  await tenantApi.createBoothItem(KITSUNE.id, { item_name: 'Deluxe Artbook', price_idr: 1_500_000 });
  const booth = findBoothById(loadLocalDataset(), TENANT_EVENT_IDS.T01)!;
  assert.deepEqual([booth.brand_name, booth.booth_number], ['Fox Den', 'A-01']);
  assert.match(setupPanel(true), /Deluxe Artbook/);
});

test('only the owner manages a brand: other sellers, visitors and organizers get a 403', async () => {
  for (const user of [NEKO.owner_user_id, VISITOR, USER_IDS.ADMIN]) {
    setLocalSessionUserId(user);
    await assert.rejects(tenantApi.updateBrandProfile(KITSUNE.id, { description: 'x' }), httpError(403));
    await assert.rejects(fanmeetApi.getBrandFanmeetSettings(KITSUNE.id), httpError(403));
    await assert.rejects(fanmeetApi.updateBrandFanmeetSettings(KITSUNE.id, {}), httpError(403));
    await assert.rejects(digitalApi.getBoothAlbums(KITSUNE.id), httpError(403));
  }
  assert.equal(brandNow().description, KITSUNE.description);
  await assert.rejects(tenantApi.updateBrandProfile('missing', {}), httpError(404));
});

// ---------------------------------------------------------------------------
// Rp fields on phones
// ---------------------------------------------------------------------------
test('phones: the item price shares its row with the photo only, and every control is 44px tall', () => {
  for (const atEvent of [false, true]) {
    if (atEvent) saveLocalDataset(cloneSeedDataset());
    const html = setupPanel(atEvent);
    const form = html.slice(html.lastIndexOf('<form', html.indexOf('aria-label="Item name"')));
    assert.match(form, /^<form class="[^"]*\bgrid grid-cols-2\b[^"]*\bsm:flex\b/);

    // Row 1: name. Row 2: photo + price. Row 3: stock | type. Last: Add.
    assert.match(tagOf(form, 'Item name'), /\bcol-span-2\b/);
    const row = form.slice(form.lastIndexOf('<div class="col-span-2 flex', form.indexOf('aria-label="Item price"')));
    assert.match(row, /^<div class="col-span-2 flex[^"]*\bsm:contents\b/);
    assert.ok(row.indexOf('Add photo for') < row.indexOf('aria-label="Item price"'));
    assert.match(rpWrapperOf(form, 'Item price'), /\bmin-w-0 flex-1\b/);
    const stock = tagOf(form, 'Stock \\(optional, blank = Unlimited\\)');
    assert.doesNotMatch(stock, /[" ]w-24\b/); // the fixed width is for sm and up
    assert.doesNotMatch(tagOf(form, 'New item type'), /\bcol-span-2\b/);
    const add = form.match(/<button type="submit"[^>]*>/)![0];
    assert.match(add, /\border-last col-span-2\b/);

    for (const control of [tagOf(form, 'Item name'), rpWrapperOf(form, 'Item price'), stock, tagOf(form, 'New item type'), add]) {
      assert.match(control, /[" ]min-h-\[44px\]/);
    }
  }
});

test('fanmeet goal and tier fields hold Rp 1.500.000', () => {
  const settings = {
    ...demoFanmeetSettings(KITSUNE),
    fanmeet_goal: { target_idr: 1_500_000, label: 'Pose' },
    supporter_tiers: [{ name: 'Kit', min_spend_idr: 1_500_000 }],
  };
  const html = renderToStaticMarkup(
    createElement(FanmeetSettingsPanel, { settings, saving: false, defaultOpen: true, onSave: async () => true })
  );
  assert.equal(html.match(/value="1\.500\.000"/g)?.length, 2);
  // A fixed width with room for seven digits: it neither shrinks nor pushes the row out.
  assert.match(rpWrapperOf(html, 'Tier 1 minimum spend'), /\bw-\[7\.5rem\] shrink-0\b/);
});
