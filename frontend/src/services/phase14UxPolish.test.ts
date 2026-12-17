// Phase 14: unique display names (live check), preset mascot stamp badges that
// show the booth's own Brand Name, and closed / expired meetups being deleted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS } from '../db/seed';
import {
  DISPLAY_NAME_TAKEN,
  displayNameKey,
  localDisplayNameAvailability,
} from '../features/identity/accountSettings';
import { subscribeLiveEvents } from '../lib/liveEventBus';
import { refreshPlanFor, isLiveEventType } from '../lib/liveEvents';
import {
  PRESET_MASCOTS,
  fitBrandLabel,
  matchPresetMascotId,
  parsePresetArtwork,
  presetTemplateUrl,
  renderPresetStamp,
  resolveStampImage,
} from '../lib/stampBadge';
import { blocksSubmit, displayNameCheckMessage } from '../features/identity/useDisplayNameAvailability';
import type { LiveEvent } from '../lib/liveEvents';
import {
  ApiHttpError,
  apiClient,
  loadLocalDataset,
  purgeFinishedMeetups,
  saveLocalDataset,
} from './apiClient';

const decode = (url: string) => decodeURIComponent(url.replace('data:image/svg+xml;utf8,', ''));

// ---------------------------------------------------------------------------
// 1 & 2: unique display names + live "already taken" check
// ---------------------------------------------------------------------------

test('display-name keys ignore case and surrounding whitespace', () => {
  assert.equal(displayNameKey('  RizkyPratama '), 'rizkypratama');
  const users = [{ id: 'u1', username: 'RizkyPratama' }];
  assert.deepEqual(localDisplayNameAvailability('rizkypratama', users), {
    available: false,
    reason: DISPLAY_NAME_TAKEN,
  });
  // Renaming to your own name (any case) is fine.
  assert.equal(localDisplayNameAvailability('RIZKYPRATAMA', users, 'u1').available, true);
  assert.equal(localDisplayNameAvailability('x', users).available, false);
  assert.match(localDisplayNameAvailability('x', users).reason ?? '', /2-32/);
  assert.equal(localDisplayNameAvailability('y'.repeat(33), users).available, false);
});

test('Demo Mode live check: RizkyPratama is taken in any case, unused names are free', async () => {
  for (const name of ['RizkyPratama', 'rizkypratama', '  RIZKYPRATAMA  ']) {
    const res = await apiClient.checkDisplayNameAvailable(name);
    assert.deepEqual(res, { available: false, reason: DISPLAY_NAME_TAKEN }, name);
  }
  assert.deepEqual(await apiClient.checkDisplayNameAvailable('Totally Unused 42'), {
    available: true,
    reason: null,
  });
  // Only {available, reason}: never an email or user id.
  const res = await apiClient.checkDisplayNameAvailable('RizkyPratama');
  assert.deepEqual(Object.keys(res).sort(), ['available', 'reason']);
});

test('Demo Mode register rejects a case-insensitive duplicate display name with 409', async () => {
  await assert.rejects(
    apiClient.register({ email: 'dup14@demo.id', username: 'rizkypratama', password: 'pw123456' }),
    (err: unknown) => err instanceof ApiHttpError && err.status === 409 && err.message === DISPLAY_NAME_TAKEN
  );
});

test('inline notices for the Create Account Display Name field', () => {
  assert.equal(
    displayNameCheckMessage({ status: 'taken', name: 'RizkyPratama' }),
    '"RizkyPratama" is already taken — please choose another name.'
  );
  assert.equal(displayNameCheckMessage({ status: 'available', name: 'Fresh' }), 'Display name is available');
  assert.equal(displayNameCheckMessage({ status: 'checking', name: 'Fresh' }), 'Checking availability...');
  assert.equal(displayNameCheckMessage({ status: 'idle' }), null);
  assert.equal(blocksSubmit({ status: 'taken', name: 'RizkyPratama' }), true);
  assert.equal(blocksSubmit({ status: 'invalid', name: 'x', reason: 'too short' }), true);
  assert.equal(blocksSubmit({ status: 'checking', name: 'Fresh' }), false);
  assert.equal(blocksSubmit({ status: 'available', name: 'Fresh' }), false);
});

// ---------------------------------------------------------------------------
// 3: preset mascot stamps show the booth's Brand Name
// ---------------------------------------------------------------------------

test('preset templates carry no hardcoded label; picker labels are neutral', () => {
  assert.deepEqual(
    PRESET_MASCOTS.map((p) => p.label),
    ['Fox', 'Cat', 'Mecha', 'Swords', 'Matcha', 'Arcade']
  );
  for (const preset of PRESET_MASCOTS) {
    const svg = decode(presetTemplateUrl(preset));
    assert.ok(!/KITSUNE|NEKO|MECHA|STAR|CAFE|ARCADE/.test(svg), preset.id);
    assert.equal(matchPresetMascotId(presetTemplateUrl(preset)), preset.id);
  }
});

test('the Mecha preset renders the booth Brand Name under the robot', () => {
  const mecha = PRESET_MASCOTS.find((p) => p.id === 'mecha')!;
  const svg = decode(resolveStampImage(presetTemplateUrl(mecha), 'Gundam Garage Indo')!);
  assert.ok(svg.includes('🤖'));
  assert.ok(svg.includes('Gundam Garage') && svg.includes('Indo'));
  assert.ok(!svg.includes('MECHA'));
});

test('legacy seeded stamps with a baked-in label are re-rendered with the brand name', () => {
  const booth = DEMO_SEED_DATA.tenant_events.find((te) => te.id === TENANT_EVENT_IDS.T01)!;
  const brand = DEMO_SEED_DATA.tenants.find((t) => t.id === booth.tenant_id)!;
  const legacyUrl = brand.default_stamp_image_url ?? booth.stamp_image_url!;
  assert.ok(decode(legacyUrl).includes('KITSUNE'));
  assert.equal(matchPresetMascotId(legacyUrl), 'kitsune');

  const svg = decode(resolveStampImage(legacyUrl, 'Starlight Cosplay Props')!);
  assert.ok(!svg.includes('>KITSUNE<'));
  assert.ok(svg.includes('Starlight Cosplay Props') || (svg.includes('Starlight') && svg.includes('Props')));
});

test('long brand names wrap to at most 2 clamped lines that fit the badge', () => {
  const kitsune = fitBrandLabel('Kitsune Ink Studio');
  assert.equal(kitsune.lines.length, 2);
  assert.ok(kitsune.fontSize >= 9 && kitsune.fontSize <= 11);

  assert.deepEqual(fitBrandLabel('Starlight Cosplay Props').lines, ['Starlight', 'Cosplay Props']);

  const short = fitBrandLabel('Neko');
  assert.deepEqual(short.lines, ['Neko']);
  assert.ok(short.fontSize >= 12);

  const huge = fitBrandLabel('Supercalifragilisticexpialidocious Mega Convention Merch Emporium Deluxe');
  assert.ok(huge.lines.length <= 2);
  for (const line of huge.lines) {
    assert.ok(line.length * huge.fontSize * 0.6 <= 104 + 0.01, line);
  }
  assert.ok(huge.lines.some((l) => l.endsWith('…')));
});

test('brand names are XML-escaped and uploads pass through untouched', () => {
  const fox = PRESET_MASCOTS[0];
  const svg = decode(renderPresetStamp(fox, 'Tom & <Jerry>'));
  assert.ok(svg.includes('Tom &#38; &#60;Jerry&#62;'));
  assert.ok(parsePresetArtwork(renderPresetStamp(fox, 'Anything')));
  const upload = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';
  assert.equal(resolveStampImage(upload, 'Brand'), upload);
  assert.equal(resolveStampImage(null, 'Brand'), null);
});

// ---------------------------------------------------------------------------
// 4: closed / expired meetups are deleted (Demo Mode)
// ---------------------------------------------------------------------------

test('meetup.deleted is a known live event that refreshes meetups', () => {
  assert.ok(isLiveEventType('meetup.deleted'));
  assert.deepEqual(refreshPlanFor('meetup.deleted'), { eventData: false, meetups: true, leaderboard: false });
});

test('purgeFinishedMeetups removes closed / expired meetups but never announcements', () => {
  const now = Date.parse('2026-12-17T10:00:00Z');
  const base = DEMO_SEED_DATA.event_chat_messages[0];
  const rows = [
    { ...base, id: 'live', message_type: 'looking_for' as const, expires_at: '2026-12-17T10:30:00Z', closed_at: null },
    { ...base, id: 'expired', message_type: 'looking_for' as const, expires_at: '2026-12-17T09:59:00Z', closed_at: null },
    { ...base, id: 'closed', message_type: 'looking_for' as const, expires_at: null, closed_at: '2026-12-17T09:00:00Z' },
    { ...base, id: 'ann', message_type: 'admin_announcement' as const, expires_at: null, closed_at: null },
  ];
  const { kept, removed } = purgeFinishedMeetups(rows, now);
  assert.deepEqual(kept.map((m) => m.id), ['live', 'ann']);
  assert.deepEqual(removed.map((m) => m.id).sort(), ['closed', 'expired']);
});

test('Demo Mode: closing a meetup deletes it and broadcasts meetup.deleted', async () => {
  const buyer = await apiClient.loginDemo('active_buyer');
  const { message } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    {
      message_type: 'looking_for',
      target_character: 'Frieren',
      target_location: 'Main Stage',
      target_activity: 'Photoshoot',
      duration_minutes: 30,
    },
    buyer.user
  );

  const seen: LiveEvent[] = [];
  const unsubscribe = subscribeLiveEvents((e) => seen.push(e));
  try {
    const res = await apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, message.id, buyer.user);
    assert.deepEqual(res, {
      ok: true,
      deleted: true,
      message_id: message.id,
      event_id: EVENT_IDS.ACTIVE_COMIFURO,
    });
  } finally {
    unsubscribe();
  }
  assert.ok(seen.some((e) => e.type === 'meetup.deleted' && e.message_id === message.id));
  assert.ok(!loadLocalDataset().event_chat_messages.some((m) => m.id === message.id));
  const feed = await apiClient.getEventMeetups(EVENT_IDS.ACTIVE_COMIFURO);
  assert.ok(!feed.messages.some((m) => m.id === message.id));

  // Closing again: it is gone.
  await assert.rejects(
    apiClient.closeMeetup(EVENT_IDS.ACTIVE_COMIFURO, message.id, buyer.user),
    (err: unknown) => err instanceof ApiHttpError && err.status === 404
  );
});

test('Demo Mode: expired meetups are deleted on fetch and never listed', async () => {
  const buyer = await apiClient.loginDemo('active_buyer');
  const { message } = await apiClient.createMeetupMessage(
    EVENT_IDS.ACTIVE_COMIFURO,
    { message_type: 'looking_for', target_character: 'Anya', target_location: 'Main Stage', target_activity: 'Hangout', duration_minutes: 5 },
    buyer.user
  );
  // Fast-forward this post past its timer.
  const ds = loadLocalDataset();
  saveLocalDataset({
    ...ds,
    event_chat_messages: ds.event_chat_messages.map((m) =>
      m.id === message.id ? { ...m, expires_at: new Date(Date.now() - 1000).toISOString() } : m
    ),
  });

  const feed = await apiClient.getEventMeetups(EVENT_IDS.ACTIVE_COMIFURO);
  assert.ok(!feed.messages.some((m) => m.id === message.id));
  assert.ok(!loadLocalDataset().event_chat_messages.some((m) => m.id === message.id));
  assert.ok(
    !loadLocalDataset().event_chat_messages.some(
      (m) => m.message_type === 'looking_for' && m.closed_at
    ),
    'no closed meetups are kept'
  );
});
