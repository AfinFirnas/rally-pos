// Phase 24 in Demo Mode: landing page and single-event spotlight, the six
// console tabs with bounties off, Edit Event, and the photo-first POS catalog.
// Twin of backend/tests/test_phase24_db.py.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { OfflineSyncBadge } from '../components/OfflineSyncBadge';
import { StampPassportSection } from '../components/buyer/StampPassportSection';
import { AppProvider } from '../context/AppContext';
import { BRAND_IDS, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { EditEventForm, NewVoidPinBanner } from '../features/events/components/EditEventModal';
import { countdownParts, eventStartMs, spotlightStatus } from '../features/events/eventCountdown';
import { eventChanges, eventDraft, hasVoidPin, type EventDraft } from '../features/events/eventEdit';
import { ADMIN_TABS, AdminTabs } from '../features/events/pages/admin/AdminTabs';
import { RadarTab } from '../features/events/pages/admin/RadarTab';
import type { BountyTools } from '../features/events/pages/admin/useBounties';
import { AuthPage } from '../features/identity/pages/AuthPage';
import { LandingPage, LiveEventsList } from '../features/landing/pages/LandingPage';
import { showsBoothCount, type PublicEvent } from '../features/landing/publicEvents';
import { catalogGridClass, PosCatalogCard } from '../features/sales/components/PosCatalogCard';
import { offlineQueue } from '../features/sales/offlineQueue';
import { buildEventBooths } from '../lib/booths';
import { isBountiesEnabled } from '../lib/bounties';
import { TrophyBadgesSection } from '../pages/profile/ProfileSections';
import { withBounties } from '../testing/bountiesOn';
import { installFakeBrowser } from '../testing/fakeBrowser';
import type { Event, TenantItem } from '../types/types';
import { apiClient, loadLocalDataset, setLocalSessionUserId } from './apiClient';
import { mutateLocalDataset } from './api/localStore';

const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

installFakeBrowser();

const EVENT = EVENT_IDS.ACTIVE_COMIFURO;
const BOOTH = TENANT_EVENT_IDS.T01;
const PIN = '123456';

const render = (element: ReactElement, at = '/') =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { initialEntries: [at] }, createElement(AppProvider, null, element))
  ).replace(/\u00a0/g, ' ');

const storedEvent = (): Event => loadLocalDataset().events.find((e) => e.id === EVENT)!;

beforeEach(() => {
  apiClient.resetLocalState();
  setLocalSessionUserId(null);
});

// ---------------------------------------------------------------------------
// 1. Landing page and spotlight
// ---------------------------------------------------------------------------
const publicEvent = (id: string, changes: Partial<PublicEvent> = {}): PublicEvent => ({
  id,
  name: `Convention ${id}`,
  description: 'Two halls of artists.',
  date: null,
  end_date: null,
  time: null,
  location: 'ICE BSD City',
  status: 'active',
  booth_count: 1,
  ticketing_label: null,
  ...changes,
});

const liveEvents = (...events: PublicEvent[]) => render(createElement(LiveEventsList, { events, signedIn: false }));

test('the Synced badge is for signed-in people only', () => {
  const badge = createElement(OfflineSyncBadge, { pill: true });
  assert.equal(render(badge), '');
  assert.doesNotMatch(render(createElement(LandingPage)), /Synced/);
  for (const url of ['/auth', '/auth?mode=register']) assert.doesNotMatch(render(createElement(AuthPage), url), /Synced/);

  setLocalSessionUserId(USER_IDS.BUYER_01);
  assert.match(render(badge), /Synced/);
});

test('waiting sales take little room in the landing header, but are still announced in full', async () => {
  // The queue publishes its state only while a badge listens.
  const stopListening = offlineQueue.subscribe(() => {});
  const queued = await offlineQueue.enqueueTransaction({
    eventId: EVENT,
    tenantEventId: BOOTH,
    participantId: null,
    buyerQrCode: 'CF-0001',
    actualAmountIdr: 50000,
    leaderboardAmountIdr: 50000,
    multiplierApplied: 1,
    hitHiddenBounty: false,
    hiddenBountyBonusIdr: 0,
    isFlagged: false,
    flagReason: null,
    items: [],
  });
  try {
    const landing = render(createElement(OfflineSyncBadge, { pill: true }));
    assert.equal(landing.replace(/<[^>]*>/g, ''), 'Offline · 1 queued');
    assert.equal(landing.replace(/<span class="max-sm:sr-only">[^<]*<\/span>/g, '').replace(/<[^>]*>/g, ''), '1');
    assert.doesNotMatch(render(createElement(OfflineSyncBadge)), /max-sm:sr-only/, 'the app header has room');
  } finally {
    await offlineQueue.removeQueuedTransaction(queued.clientTxId);
    stopListening();
  }
});

test('the landing header drops the whole name before a control can cover it', () => {
  const home = render(createElement(LandingPage)).match(/<a [^>]*aria-label="RallyPOS home"[^>]*>/)![0];
  for (const cls of ['h-7', 'min-w-0', 'flex-wrap', 'overflow-hidden']) assert.match(home, new RegExp(`[" ]${cls}[" ]`));
});

test('the landing page sells what RallyPOS does and lets visitors browse first', () => {
  const html = render(createElement(LandingPage));
  for (const promise of [/QRIS/, /HD Photo Pack/i, /podium/i, /stamp/i]) assert.match(html, promise);
  assert.match(html, /Get Started/);
  assert.match(html, /href="#live-events"[^>]*>(?:(?!<\/a>).)*Browse Live Events/);
  assert.doesNotMatch(html, /KYUUCON|only you can see|private/i);
});

test('exactly one live event is a full-width spotlight; two are a grid again', () => {
  const one = liveEvents(publicEvent('a'));
  assert.match(one, /data-event-spotlight/);
  assert.match(one, /LIVE NOW/);
  assert.match(one, /Convention a/);
  assert.match(one, /ICE BSD City/);
  assert.match(one, /Sign in to join/);
  assert.doesNotMatch(one, /<ul/);

  const two = liveEvents(publicEvent('a'), publicEvent('b'));
  assert.doesNotMatch(two, /data-event-spotlight/);
  assert.match(two, /<ul/);
});

test('the spotlight counts down until the doors open, then says LIVE NOW', () => {
  const html = liveEvents(publicEvent('soon', { date: '2099-05-01', time: '10:00 – 18:00 WIB' }));
  assert.match(html, /role="timer"/);
  assert.doesNotMatch(html, /LIVE NOW/);

  const event = { date: '2026-05-01', end_date: '2026-05-02', time: '10:30 – 18:00 WIB' };
  const opening = new Date(2026, 4, 1, 10, 30).getTime();
  assert.equal(eventStartMs(event), opening);
  assert.equal(spotlightStatus(event, opening - 1), 'countdown');
  assert.equal(spotlightStatus(event, opening), 'live');
  assert.equal(spotlightStatus(event, new Date(2026, 4, 3, 12).getTime()), 'open');
  assert.deepEqual(countdownParts(opening, opening - 90_061_000), { days: 1, hours: 1, minutes: 1, seconds: 1 });
});

test('a booth count shows from three booths on', () => {
  assert.deepEqual([0, 1, 2, 3, 40].map(showsBoothCount), [false, false, false, true, true]);
  for (const count of [1, 2]) {
    const few = publicEvent('a', { booth_count: count });
    assert.doesNotMatch(liveEvents(few), /\d+ booths?\b/);
    assert.doesNotMatch(liveEvents(few, { ...few, id: 'b' }), /\d+ booths?\b/);
  }
  assert.match(liveEvents(publicEvent('a', { booth_count: 3 })), /3 booths/);
});

// ---------------------------------------------------------------------------
// 2. Six tabs, no bounties
// ---------------------------------------------------------------------------
const NO_TOOLS = { radarBooths: [], selectedColdBoothIds: [] } as unknown as BountyTools;
const radar = () =>
  render(createElement(RadarTab, { selectedEvent: storedEvent(), bounties: NO_TOOLS, onOpenTickets: () => {} }));
const passport = () => {
  const eventBooths = buildEventBooths(loadLocalDataset(), EVENT);
  return render(
    createElement(StampPassportSection, {
      event: storedEvent(),
      eventBooths,
      filteredBooths: eventBooths,
      stampedBoothIds: new Set<string>(),
      spotlightBoothIds: new Set(eventBooths.filter((b) => b.is_cold_bounty).map((b) => b.id)),
      joined: false,
      checkInStamp: null,
      albumFilter: 'all',
      onFilterChange: () => {},
      onSelectBooth: () => {},
    } as never)
  );
};
const trophies = () => render(createElement(TrophyBadgesSection, { earnedBadgeSet: new Set(['Bounty Hunter']) }));

test('the console has exactly these six tabs, on one row that scrolls', () => {
  assert.deepEqual(
    ADMIN_TABS.map((tab) => tab.label),
    ['Floor Traffic Radar', 'Ledger & Alerts', 'Event Ticket Codes', 'Ticketing API', 'Events', 'Storage']
  );
  const html = render(createElement(AdminTabs, { activeTab: 'storage', onSelect: () => {}, alertCount: 2 }));
  assert.equal(html.match(/<button/g)?.length, 6);
  assert.match(html, /<nav[^>]*flex-nowrap[^>]*overflow-x-auto/);
  assert.equal(html.match(/whitespace-nowrap/g)?.length, 6);
  assert.equal(html.match(/aria-current="page"/g)?.length, 1);
  assert.match(html, /Ledger &amp; Alerts<span[^>]*>2</);
});

test('bounties are off unless VITE_ENABLE_BOUNTIES says true', () => {
  assert.equal(isBountiesEnabled(), false);
  for (const flag of ['', 'false', '0', undefined]) assert.equal(isBountiesEnabled(flag), false);
  assert.equal(isBountiesEnabled(' TRUE '), true);
});

test('with bounties off nobody sees one, though the demo data has them', async () => {
  assert.ok(loadLocalDataset().tenant_events.some((te) => te.is_cold_bounty && te.is_hidden_bounty));
  for (const html of [radar(), passport(), trophies()]) assert.doesNotMatch(html, /bounty|spotlight/i);
  assert.match(radar(), /Kitsune Ink Studio/);
  assert.match(trophies(), /Completionist/);

  await withBounties(() => {
    assert.match(radar(), /Trigger 30m Gold Bounty/);
    assert.match(passport(), /Gold Spotlight/);
    assert.match(trophies(), /Bounty Hunter/);
  });
});

test('Demo Mode refuses every bounty call and pays none, like the server', async () => {
  const before = loadLocalDataset().tenant_events;
  const off = { status: 404, message: 'Bounties are switched off.' };
  await assert.rejects(apiClient.activateColdBounty(EVENT, { tenant_event_ids: [BOOTH], multiplier: 1.5 }), off);
  await assert.rejects(apiClient.clearColdBounty(EVENT, BOOTH), off);
  await assert.rejects(apiClient.toggleHiddenBounty(BOOTH, true), off);
  await assert.rejects(apiClient.rotateHiddenBounties(EVENT), off);
  assert.deepEqual(loadLocalDataset().tenant_events, before);

  // D-02 has both kinds stored.
  const sale = await sell(await newVisitor(), 50_000, TENANT_EVENT_IDS.T07);
  assert.equal(sale.hidden_bounty_triggered, false);
  assert.equal(sale.transaction.leaderboard_amount_idr, 50_000);
});

// ---------------------------------------------------------------------------
// 3. Edit Event
// ---------------------------------------------------------------------------
async function newVisitor(): Promise<string> {
  const { user } = await apiClient.loginDemo('fresh_buyer');
  return (await apiClient.checkInEvent(EVENT, { uid_code: 'TKT-DEMO-BYR' }, user.id)).participant.qr_code;
}

let sales = 0;
const sell = (qr: string, amount: number, booth: string = BOOTH) =>
  apiClient.processPosCheckout({
    client_tx_id: `phase24-${(sales += 1)}`,
    event_id: EVENT,
    tenant_event_id: booth,
    buyer_qr_code: qr,
    actual_amount_idr: amount,
    items: [{ tenant_item_id: null, item_name: 'Print', quantity: 1, unit_price_idr: amount }],
  });

/** Moves every stored sale and stamp back, past the same-booth cooldown. */
const tenMinutesPass = () => {
  const back = (iso: string) => new Date(Date.parse(iso) - 600_000).toISOString();
  mutateLocalDataset((prev) => ({
    next: {
      ...prev,
      transactions: prev.transactions.map((tx) => ({ ...tx, created_at: back(tx.created_at) })),
      stamps: prev.stamps.map((s) => ({ ...s, unlocked_at: back(s.unlocked_at) })),
    },
    result: null,
  }));
};

const edited = (changes: Partial<EventDraft>) => eventChanges(storedEvent(), { ...eventDraft(storedEvent()), ...changes });

test('the form opens with the values of the event', () => {
  const event = storedEvent();
  const html = render(
    createElement(EditEventForm, {
      event: { ...event, min_stamp_spend_idr: 1_250_000, start_date: '2026-11-14', venue_location: 'Hall 5' },
      draft: eventDraft({ ...event, min_stamp_spend_idr: 1_250_000, start_date: '2026-11-14', venue_location: 'Hall 5' }),
      onChange: () => {},
      onSubmit: () => {},
      formId: 'edit',
    })
  );
  assert.ok(html.includes(`value="${event.name}"`));
  assert.match(html, /Min Spend \/ Stamp \(Rp\)/);
  assert.match(html, /value="1\.250\.000"/);
  assert.match(html, /value="2026-11-14"/);
  assert.match(html, /value="Hall 5"/);
  assert.match(html, /Global Void PIN/);
  assert.match(html, /Rotate PIN/);
  assert.ok(!html.includes(event.admin_void_pin), 'the current PIN stays hidden until asked for');
});

test('only what changed is sent, and bad values are refused before that', () => {
  assert.deepEqual(edited({}), {});
  assert.deepEqual(edited({ name: '  Comifuro XX ', minSpendIdr: 0 }), { name: 'Comifuro XX', min_stamp_spend_idr: 0 });
  assert.deepEqual(edited({ startDate: '2026-11-14', endDate: '2026-11-15' }), {
    start_date: '2026-11-14',
    end_date: '2026-11-15',
  });
  assert.deepEqual(edited({ newVoidPin: '4826' }), { admin_void_pin: '4826' });

  for (const [changes, message] of [
    [{ name: ' ' }, /Event title/],
    [{ minSpendIdr: null }, /min spend/i],
    [{ minSpendIdr: -1 }, /0 or more/],
    [{ startDate: '2026-11-15', endDate: '2026-11-14' }, /End date cannot be before/],
    [{ startDate: '', endDate: '2026-11-14' }, /Add a start date/],
    [{ newVoidPin: '123' }, /4 to 6 digits/],
    [{ newVoidPin: '1234567' }, /4 to 6 digits/],
    [{ newVoidPin: PIN }, /already the Void PIN/],
  ] as const) {
    assert.throws(() => edited(changes), message, JSON.stringify(changes));
  }
});

test('Demo Mode saves the edit like the server, and refuses what it refuses', async () => {
  const { event } = await apiClient.updateEventDetails(EVENT, {
    name: 'Comifuro XX',
    venue_location: 'JIEXPO Hall D',
    start_date: '2026-11-14',
    end_date: '2026-11-14',
    min_stamp_spend_idr: 75_000,
    admin_void_pin: '4826',
  });
  assert.deepEqual(loadLocalDataset().events.find((e) => e.id === EVENT), event);
  assert.deepEqual(
    [event.name, event.venue_location, event.start_date, event.end_date, event.min_stamp_spend_idr],
    ['Comifuro XX', 'JIEXPO Hall D', '2026-11-14', null, 75_000]
  );
  assert.equal(hasVoidPin(event), true);
  for (const bad of [{ admin_void_pin: 'abcd' }, { min_stamp_spend_idr: -5 }, { name: 'x' }]) {
    await assert.rejects(apiClient.updateEventDetails(EVENT, bad), { status: 422 });
  }
  assert.deepEqual(storedEvent(), event);
});

test('a new PIN voids sales and the old one does not', async () => {
  const sale = await sell(await newVisitor(), 50_000);
  await apiClient.updateEventDetails(EVENT, { admin_void_pin: '4826' });
  const voidWith = (admin_void_pin: string) =>
    apiClient.reversePosTransaction({ transaction_id: sale.transaction.id, admin_void_pin }, USER_IDS.MERCHANT_01);
  await assert.rejects(voidWith(PIN), { status: 403 });
  assert.equal((await voidWith('4826')).transaction.status, 'voided');

  const banner = render(createElement(NewVoidPinBanner, { eventName: 'Comifuro XX', pin: '4826', onDismiss: () => {} }));
  assert.match(banner, />4826</);
  assert.match(banner, /Copy/);
});

test('a higher min spend counts from the next sale on and takes no stamp back', async () => {
  const qr = await newVisitor();
  const stamped = await sell(qr, 25_000);
  assert.ok(stamped.unlocked_stamp);
  await apiClient.updateEventDetails(EVENT, { min_stamp_spend_idr: 100_000 });
  assert.ok(loadLocalDataset().stamps.some((s) => s.id === stamped.unlocked_stamp!.id));
  assert.equal((await sell(qr, 25_000, TENANT_EVENT_IDS.T02)).unlocked_stamp, null);

  // Voiding another small sale at the booth must not judge the stamp by the new minimum.
  tenMinutesPass();
  const second = await sell(qr, 30_000);
  const voided = await apiClient.reversePosTransaction({
    transaction_id: second.transaction.id,
    admin_void_pin: PIN,
  });
  assert.equal(voided.reversed_stamp_id, null);
  const last = await apiClient.reversePosTransaction({
    transaction_id: stamped.transaction.id,
    admin_void_pin: PIN,
  });
  assert.equal(last.reversed_stamp_id, stamped.unlocked_stamp!.id);
});

// ---------------------------------------------------------------------------
// 4. POS catalog
// ---------------------------------------------------------------------------
const ITEM: TenantItem = {
  id: 'item-1',
  tenant_id: BRAND_IDS.KITSUNE,
  item_name: 'Hologram Shikishi Board',
  price_idr: 85_000,
  sort_order: 0,
  is_active: true,
  image_url: null,
  stock_qty: null,
  item_type: 'physical',
  created_at: '2026-01-01T00:00:00.000Z',
};
const card = (item: Partial<TenantItem> = {}, quantity = 0, capNote: string | null = null) =>
  render(
    createElement(PosCatalogCard, { item: { ...ITEM, ...item }, quantity, capNote, onAdd: () => {}, onRemoveOne: () => {} })
  );

test('POS card: a 1:1 photo, or a placeholder in the same square', () => {
  const photo = card({ image_url: 'data:image/png;base64,AAAA' });
  assert.match(photo, /aspect-square[^>]*>.*<img[^>]*object-cover/);
  assert.doesNotMatch(photo, /data-placeholder/);

  assert.match(card(), /aspect-square[^>]*>.*data-placeholder="physical"/);
  assert.match(card({ item_type: 'digital' }), /data-placeholder="digital".*Photo Pack/);
  assert.match(card(), /line-clamp-2[^>]*>Hologram Shikishi Board</);
  assert.match(card(), />Rp 85\.000</);
});

test('POS card: ×N and the minus appear with the first unit', () => {
  const empty = card();
  assert.doesNotMatch(empty, /×|Remove one/);
  assert.equal(empty.match(/<button/g)?.length, 1);

  const two = card({}, 2);
  assert.match(two, />×2</);
  assert.match(two, /aria-label="Remove one Hologram Shikishi Board"/);
  assert.match(two, /border-brand/);
  // Two buttons side by side, never one inside the other.
  assert.match(two, /^(?:(?!<button).)*<button(?:(?!<button).)*<\/button><button(?:(?!<button).)*<\/button><\/div>$/s);
});

test('POS card: stock pills and Sold Out', () => {
  assert.match(card({ stock_qty: 3 }), /bg-warning-500[^>]*>3 left</);
  assert.doesNotMatch(card({ stock_qty: 40 }), /bg-warning-500/);
  assert.match(card({ stock_qty: 3 }, 3, 'Max stock (3)'), /role="status"[^>]*>Max stock \(3\)</);
  assert.doesNotMatch(card(), /\d left/);

  const gone = card({ stock_qty: 0 });
  assert.match(gone, /<button[^>]* disabled=""[^>]*sold out/);
  assert.match(gone, />Sold Out</);
  assert.match(gone, /opacity-40 grayscale/);
});

test('POS grid: two cards on phones, three from tablets, at most four', () => {
  assert.match(catalogGridClass(false), /\bgrid-cols-2\b.*\bsm:grid-cols-3\b/);
  assert.match(catalogGridClass(true), /\bgrid-cols-2\b.*\bsm:grid-cols-3\b.*\bxl:grid-cols-4\b/);
});

test('still no backdrop-filter anywhere in the app', () => {
  const css = readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /backdrop-filter/);
});
