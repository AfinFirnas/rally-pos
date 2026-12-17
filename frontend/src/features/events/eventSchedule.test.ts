import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEMO_SEED_DATA, EVENT_IDS } from '../../db/seed';
import { apiClient, ApiHttpError } from '../../services/apiClient';
import {
  formatEventDateRange,
  getEventScheduleParts,
  hasEventSchedule,
  normalizeEventSchedule,
  parseIsoDate,
} from './eventSchedule';
import { THEMES } from '../../lib/theme';

test('date ranges format compactly for single and multi-day conventions', () => {
  assert.equal(formatEventDateRange('2024-11-16'), '16 Nov 2024');
  assert.equal(formatEventDateRange('2024-11-16', null), '16 Nov 2024');
  assert.equal(formatEventDateRange('2024-11-16', '2024-11-16'), '16 Nov 2024');
  assert.equal(formatEventDateRange('2026-11-14', '2026-11-15'), '14–15 Nov 2026');
  assert.equal(formatEventDateRange('2026-11-30', '2026-12-01'), '30 Nov – 1 Dec 2026');
  assert.equal(formatEventDateRange('2026-12-31', '2027-01-01'), '31 Dec 2026 – 1 Jan 2027');
  assert.equal(formatEventDateRange(null, '2026-11-15'), null);
  assert.equal(formatEventDateRange('2026-02-30'), null);
  assert.equal(formatEventDateRange('14 Nov 2026'), null);
  assert.equal(parseIsoDate('2028-02-29')?.d, 29);
});

test('schedule input is cleaned and validated like the backend', () => {
  assert.deepEqual(
    normalizeEventSchedule({
      start_date: '2026-11-14',
      end_date: '2026-11-15',
      event_time: '  10:00 –  18:00 WIB ',
      venue_location: ' ICE BSD City,  Hall 5–7 ',
    }),
    {
      start_date: '2026-11-14',
      end_date: '2026-11-15',
      event_time: '10:00 – 18:00 WIB',
      venue_location: 'ICE BSD City, Hall 5–7',
    }
  );
  assert.deepEqual(normalizeEventSchedule({ start_date: '', event_time: '   ' }), {
    start_date: null,
    end_date: null,
    event_time: null,
    venue_location: null,
  });
  assert.equal(normalizeEventSchedule({ start_date: '2026-11-14', end_date: '2026-11-14' }).end_date, null);
  assert.throws(() => normalizeEventSchedule({ end_date: '2026-11-14' }), /start date before/);
  assert.throws(
    () => normalizeEventSchedule({ start_date: '2026-11-15', end_date: '2026-11-14' }),
    /before the start date/
  );
  assert.throws(() => normalizeEventSchedule({ event_time: 'x'.repeat(61) }), /at most 60/);
  assert.throws(() => normalizeEventSchedule({ venue_location: 'x'.repeat(161) }), /at most 160/);
});

test('schedule parts omit whatever an event does not set', () => {
  const none = getEventScheduleParts({ start_date: null, end_date: null, event_time: null, venue_location: null });
  assert.equal(hasEventSchedule(none), false);
  const legacy = getEventScheduleParts({});
  assert.equal(hasEventSchedule(legacy), false);
  const venueOnly = getEventScheduleParts({ venue_location: 'Smesco Convention Hall, Jakarta' });
  assert.deepEqual(venueOnly, { date: null, time: null, location: 'Smesco Convention Hall, Jakarta' });
});

test('Demo seed events carry the same schedule & venue as backend seed.sql', () => {
  const seedSql = readFileSync(path.resolve(process.cwd(), '..', 'backend', 'sql', 'seed.sql'), 'utf8');
  for (const id of [EVENT_IDS.ACTIVE_COMIFURO, EVENT_IDS.ARCHIVED_CSF]) {
    const ev = DEMO_SEED_DATA.events.find((e) => e.id === id)!;
    assert.ok(ev.start_date && ev.event_time && ev.venue_location, `seed event ${ev.name} has a schedule`);
    const row = seedSql.split('\n').find((line) => line.includes('INTO public.events') && line.includes(id));
    assert.ok(row, `seed.sql row for ${id}`);
    for (const value of [ev.start_date, ev.end_date, ev.event_time, ev.venue_location]) {
      assert.ok(row!.includes(`'${value}'`), `${ev.name}: seed.sql has ${value}`);
    }
  }
});

test('Demo Mode: create event stores date, time & venue; bad ranges are 422', async () => {
  apiClient.resetLocalState();
  const admin = await apiClient.loginDemo('admin');
  const base = { description: '', min_stamp_spend_idr: 20_000, admin_void_pin: '4321' };

  const { event } = await apiClient.createEvent(
    {
      ...base,
      name: 'Schedule Fest',
      start_date: '2026-11-14',
      end_date: '2026-11-15',
      event_time: ' 10:00 – 18:00 WIB ',
      venue_location: 'ICE BSD City, Hall 5–7',
    },
    admin.user.id
  );
  assert.equal(event.status, 'draft');
  assert.equal(event.start_date, '2026-11-14');
  assert.equal(event.end_date, '2026-11-15');
  assert.equal(event.event_time, '10:00 – 18:00 WIB');
  assert.equal(event.venue_location, 'ICE BSD City, Hall 5–7');
  assert.equal(getEventScheduleParts(event).date, '14–15 Nov 2026');

  const { event: bare } = await apiClient.createEvent({ ...base, name: 'Bare Fest' }, admin.user.id);
  assert.deepEqual(
    [bare.start_date, bare.end_date, bare.event_time, bare.venue_location],
    [null, null, null, null]
  );

  await assert.rejects(
    () =>
      apiClient.createEvent(
        { ...base, name: 'Backwards Fest', start_date: '2026-11-15', end_date: '2026-11-14' },
        admin.user.id
      ),
    (err: unknown) => err instanceof ApiHttpError && err.status === 422
  );

  const boot = await apiClient.getEvents();
  const stored = boot.events.find((e) => e.id === event.id)!;
  assert.equal(stored.venue_location, 'ICE BSD City, Hall 5–7');
  const comifuro = boot.events.find((e) => e.id === EVENT_IDS.ACTIVE_COMIFURO)!;
  assert.equal(getEventScheduleParts(comifuro).date, '5–6 Dec 2026');
});

// ---------------------------------------------------------------------------
// Copy checks (source-level: the test runner has no DOM)
// ---------------------------------------------------------------------------
const readSrc = (rel: string) => readFileSync(path.resolve(process.cwd(), 'src', rel), 'utf8');

test('Settings → Sky Theme: no clock times, short subtitle', () => {
  const settings = readSrc('features/identity/components/SettingsModal.tsx');
  assert.match(settings, />\s*Pick the sky behind every screen\.\s*</);
  assert.doesNotMatch(settings, /solid surfaces/);
  assert.doesNotMatch(settings, /skyTime/);
  for (const t of THEMES) {
    assert.equal('skyTime' in t, false, `${t.label} has no clock time`);
    assert.doesNotMatch(t.label, /\d{2}:\d{2}/);
  }
  assert.equal(THEMES.filter((t) => t.isDefault).map((t) => t.label).join(), 'Astronomical Dawn');
});

test('My Pass button reads "Scan QR"; the modal still names Claim Receipt QRs', () => {
  const pass = readSrc('components/buyer/BuyerDashboardPanel.tsx');
  assert.match(pass, /<span>Scan QR<\/span>/);
  assert.doesNotMatch(pass, /Scan Receipt QR/);
  const modal = readSrc('components/buyer/ScanReceiptModal.tsx');
  assert.match(modal, /Claim Receipt QR/);
});
