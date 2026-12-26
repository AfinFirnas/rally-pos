// Phase 17b: photo packs and My Collection in Demo Mode, plus the upload queue,
// ZIP and lightbox logic (backend twins: test_phase17b_*.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { unzipSync } from 'fflate';
import { DEMO_SEED_DATA, EVENT_IDS, TENANT_EVENT_IDS, USER_IDS } from '../db/seed';
import { AlbumPhotoGrid } from '../features/digital/components/AlbumPhotoGrid';
import { AlbumCard } from '../features/digital/components/DigitalPackManager';
import { ItemTypeFields } from '../features/digital/components/ItemTypeFields';
import { PackGallery } from '../features/digital/components/PackGallery';
import { PackUnlockedBanner } from '../features/digital/components/PackUnlockedBanner';
import { PhotoDropzone } from '../features/digital/components/PhotoDropzone';
import { StorageMeter } from '../features/digital/components/StorageMeter';
import { UploadList } from '../features/digital/components/UploadList';
import { digitalApi } from '../features/digital/digitalApi';
import type { AlbumDetail, CreatePhotoRequest, StorageUsage } from '../features/digital/digitalContracts';
import { clampView, FIT_VIEW, MAX_SCALE, swipeStep, tapStep, zoomAt } from '../features/digital/lightboxZoom';
import { OrganizerStoragePanel, parseQuotaMb, StorageOverviewView } from '../features/digital/organizer/OrganizerStoragePanel';
import { hasFreshPack, unlocksPack } from '../features/digital/packUnlocks';
import { chooseCollectionTab, CollectionView } from '../features/digital/pages/MyCollectionPage';
import { hasTransparency, type PreparedPhoto } from '../features/digital/photoPipeline';
import {
  fitWithin,
  formatBytes,
  moveItem,
  rejectPhotoFile,
  sniffPhotoType,
  uniqueFilenames,
  withExtension,
  zipFilename,
} from '../features/digital/photoRules';
import { PhotoUploadQueue, type UploadQueueDeps } from '../features/digital/uploadQueue';
import { zipPhotos, zipProgressLabel } from '../features/digital/zipDownload';
import { computeGlobalProfileStats } from '../pages/profile/profileStats';
import { ApiHttpError, apiClient, loadLocalDataset, saveLocalDataset } from './apiClient';
import { setLocalSessionUserId } from './api/authStorage';
import { cloneSeedDataset, loadClientDataset, mutateLocalDataset } from './api/localStore';

// Demo Mode keeps the signed-in user in localStorage.
const stored = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
  addEventListener: () => undefined,
  dispatchEvent: () => true,
};
// React's server renderer warns about the router's layout effects.
const consoleError = console.error;
console.error = (...args: unknown[]) => {
  if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) consoleError(...args);
};

const EVENT_ID = EVENT_IDS.ACTIVE_COMIFURO;
const KITSUNE = TENANT_EVENT_IDS.T01;
const NEKO = TENANT_EVENT_IDS.T02;
const brandOf = (boothId: string) => DEMO_SEED_DATA.tenant_events.find((te) => te.id === boothId)!.tenant_id;
const ownerOf = (boothId: string) => DEMO_SEED_DATA.tenants.find((t) => t.id === brandOf(boothId))!.owner_user_id;
const FOX = DEMO_SEED_DATA.digital_albums.find((a) => a.title.startsWith('Twilight Shrine'))!;
const PACK_ITEM = DEMO_SEED_DATA.tenant_items.find((i) => i.item_name === 'Twilight HD Photo Pack')!;
const BUNDLE_ITEM = DEMO_SEED_DATA.tenant_items.find((i) => i.item_name === 'Photobook + HD Album')!;

const httpError = (status: number, message?: RegExp) => (err: unknown) =>
  err instanceof ApiHttpError && err.status === status && (!message || message.test(err.message));

const markup = (element: ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

function freshDemo(asUser: string): void {
  saveLocalDataset(cloneSeedDataset());
  setLocalSessionUserId(asUser);
}

const packTitles = async (userId: string) => {
  setLocalSessionUserId(userId);
  return (await digitalApi.getMyPhotoPacks()).map((p) => p.title);
};

/** Move the visitor's purchases back, past the 3-minute same-booth cooldown. */
function waitForCooldown(): void {
  mutateLocalDataset((prev) => ({
    next: {
      ...prev,
      transactions: prev.transactions.map((tx) => ({
        ...tx,
        created_at: new Date(Date.parse(tx.created_at) - 600_000).toISOString(),
      })),
    },
    result: null,
  }));
}

let saleSeq = 0;
/** Kitsune Ink sells one menu item; without a buyer it is a walk-up sale. */
async function sell(item: typeof PACK_ITEM, buyerId: string | null) {
  const buyer = loadLocalDataset().event_participants.find(
    (p) => p.event_id === EVENT_ID && p.user_id === buyerId
  );
  saleSeq += 1;
  return apiClient.processPosCheckout(
    {
      client_tx_id: `phase17b-${saleSeq}`,
      event_id: EVENT_ID,
      tenant_event_id: KITSUNE,
      buyer_qr_code: buyer?.qr_code ?? null,
      actual_amount_idr: item.price_idr,
      items: [{ tenant_item_id: item.id, quantity: 1 }],
    },
    ownerOf(KITSUNE)
  );
}

const PHOTO: CreatePhotoRequest = {
  filename: 'shot.jpg',
  mime_type: 'image/jpeg',
  master_size_bytes: 1000,
  preview_size_bytes: 100,
  width: 3000,
  height: 2000,
};

// ---------------------------------------------------------------------------
// Unlock, claim, void
// ---------------------------------------------------------------------------
test('buying a pack or a bundle unlocks it at once, plain merch does not', async () => {
  for (const item of [PACK_ITEM, BUNDLE_ITEM]) {
    freshDemo(ownerOf(KITSUNE));
    assert.deepEqual(await packTitles(USER_IDS.BUYER_08), []);
    const res = await sell(item, USER_IDS.BUYER_08);
    assert.deepEqual(res.unlocked_albums, [{ album_id: FOX.id, title: FOX.title }]);
    assert.ok(unlocksPack(res.transaction));
    assert.deepEqual(await packTitles(USER_IDS.BUYER_08), [FOX.title]);
    assert.equal((await digitalApi.openPhotoPack(FOX.id)).photos.length, 12);
  }
  const merch = DEMO_SEED_DATA.tenant_items.find((i) => i.tenant_id === PACK_ITEM.tenant_id && !i.digital_album_id)!;
  waitForCooldown();
  const plain = await sell(merch, USER_IDS.BUYER_08);
  assert.equal(plain.unlocked_albums?.length ?? 0, 0);
  assert.equal(unlocksPack(plain.transaction), false);
});

test('a walk-up sale unlocks nothing until its Claim QR is scanned', async () => {
  freshDemo(ownerOf(KITSUNE));
  const res = await sell(PACK_ITEM, null);
  assert.equal(res.unlocked_albums?.length ?? 0, 0);
  assert.deepEqual(await packTitles(USER_IDS.BUYER_08), []);

  const claim = await apiClient.claimOrder(res.claim_token!, USER_IDS.BUYER_08);
  assert.deepEqual(claim.unlocked_albums, [{ album_id: FOX.id, title: FOX.title }]);
  assert.deepEqual(await packTitles(USER_IDS.BUYER_08), [FOX.title]);
});

test('voiding with the Event Void PIN takes the pack away: gone from the list, 403 on every link', async () => {
  freshDemo(ownerOf(KITSUNE));
  const { transaction } = await sell(PACK_ITEM, USER_IDS.BUYER_08);
  setLocalSessionUserId(USER_IDS.BUYER_08);
  const photoId = (await digitalApi.openPhotoPack(FOX.id)).photos[0].id;
  assert.match((await digitalApi.getPhotoDownloadLink(photoId)).filename, /^KITSUNE_\d+\.jpg$/);

  const pin = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_ID)!.admin_void_pin!;
  await apiClient.reversePosTransaction(
    { transaction_id: transaction.id, admin_void_pin: pin },
    ownerOf(KITSUNE)
  );
  assert.deepEqual(await packTitles(USER_IDS.BUYER_08), []);
  await assert.rejects(digitalApi.openPhotoPack(FOX.id), httpError(403));
  await assert.rejects(digitalApi.getPhotoDownloadLink(photoId), httpError(403));
  await assert.rejects(digitalApi.getPhotoPreviewLink(photoId), httpError(403));
});

test('a pack bought twice survives the void of one of the two sales', async () => {
  freshDemo(ownerOf(KITSUNE));
  const first = await sell(PACK_ITEM, USER_IDS.BUYER_08);
  waitForCooldown();
  await sell(BUNDLE_ITEM, USER_IDS.BUYER_08);
  assert.deepEqual(await packTitles(USER_IDS.BUYER_08), [FOX.title]);
  const pin = DEMO_SEED_DATA.events.find((e) => e.id === EVENT_ID)!.admin_void_pin!;
  await apiClient.reversePosTransaction(
    { transaction_id: first.transaction.id, admin_void_pin: pin },
    ownerOf(KITSUNE)
  );
  assert.deepEqual(await packTitles(USER_IDS.BUYER_08), [FOX.title]);
});

// ---------------------------------------------------------------------------
// Privacy
// ---------------------------------------------------------------------------
test('unpaid packs stay invisible: no pack tables in the UI dataset, 403 for everyone else', async () => {
  freshDemo(USER_IDS.BUYER_08);
  const visible = JSON.stringify(loadClientDataset());
  for (const secret of ['digital_albums', 'digital_album_photos', 'digital_entitlements', FOX.title, 'KITSUNE_0412']) {
    assert.equal(visible.includes(secret), false, secret);
  }
  const photoId = DEMO_SEED_DATA.digital_album_photos.find((p) => p.album_id === FOX.id)!.id;
  await assert.rejects(digitalApi.openPhotoPack(FOX.id), httpError(403));
  await assert.rejects(digitalApi.getPhotoPreviewLink(photoId), httpError(403));
  await assert.rejects(digitalApi.getBoothAlbums(brandOf(KITSUNE)), httpError(403));

  setLocalSessionUserId(ownerOf(KITSUNE));
  assert.ok((await digitalApi.getPhotoPreviewLink(photoId)).url);
});

test('the seeded packs open for RizkyPratama and draw without the internet', async () => {
  freshDemo(USER_IDS.BUYER_01);
  const packs = await digitalApi.getMyPhotoPacks();
  assert.deepEqual(packs.map((p) => [p.brand_name, p.photo_count]).sort(), [
    ['Kitsune Ink Studio', 12],
    ['Starlight Cosplay Props', 8],
  ]);
  for (const pack of packs) {
    assert.match(pack.cover_preview_url!, /^data:image\/svg\+xml/);
    assert.ok(pack.cover_photo_id);
    const { photos } = await digitalApi.openPhotoPack(pack.album_id);
    assert.equal(new Set(photos.map((p) => p.preview_url)).size, photos.length);
  }
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------
test('upload limits: 50 MB per photo, 60 per album, booth quota, global ceiling', async () => {
  freshDemo(ownerOf(NEKO));
  const { album } = await digitalApi.createAlbum(brandOf(NEKO), { title: 'Limits', description: '' });
  const reserve = (change: Partial<CreatePhotoRequest> = {}) =>
    digitalApi.startPhotoUpload(brandOf(NEKO), album.id, { ...PHOTO, ...change });

  await assert.rejects(reserve({ master_size_bytes: 50_000_001 }), httpError(413, /50 MB/));
  const kept = await reserve({ master_size_bytes: 50_000_000 });
  await digitalApi.deletePhoto(brandOf(NEKO), album.id, kept.photo_id);
  assert.equal((await digitalApi.getAlbum(brandOf(NEKO), album.id)).usage.used_bytes, 0);

  for (let i = 0; i < 60; i += 1) await reserve();
  await assert.rejects(reserve(), httpError(409, /up to 60 photos/));

  setLocalSessionUserId(USER_IDS.ADMIN);
  await digitalApi.setStorageQuota(brandOf(NEKO), 1);
  setLocalSessionUserId(ownerOf(NEKO));
  const second = await digitalApi.createAlbum(brandOf(NEKO), { title: 'Quota', description: '' });
  await assert.rejects(
    digitalApi.startPhotoUpload(brandOf(NEKO), second.album.id, { ...PHOTO, master_size_bytes: 990_000 }),
    httpError(409, /booth's storage/)
  );

  // Someone else filled the global storage: even a tiny photo is refused.
  mutateLocalDataset((prev) => ({
    next: {
      ...prev,
      digital_album_photos: prev.digital_album_photos.map((p, i) =>
        i === 0 ? { ...p, master_size_bytes: 9_500_000_000 } : p
      ),
    },
    result: null,
  }));
  await assert.rejects(
    digitalApi.startPhotoUpload(brandOf(NEKO), second.album.id, PHOTO),
    httpError(507, /storage is full/)
  );
});

test('only organizers see the storage overview, and a quota override can be taken back', async () => {
  freshDemo(ownerOf(KITSUNE));
  await assert.rejects(digitalApi.getStorageOverview(), httpError(403));
  await assert.rejects(digitalApi.setStorageQuota(brandOf(KITSUNE), 5000), httpError(403));

  setLocalSessionUserId(USER_IDS.ADMIN);
  const before = await digitalApi.getStorageOverview();
  assert.equal(before.max_bytes, 9_500_000_000);
  assert.equal(before.used_bytes, before.brands.reduce((sum, b) => sum + b.used_bytes, 0));
  assert.equal((await digitalApi.setStorageQuota(brandOf(KITSUNE), 2500)).quota_bytes, 2_500_000_000);
  setLocalSessionUserId(ownerOf(KITSUNE));
  assert.equal((await digitalApi.getBoothAlbums(brandOf(KITSUNE))).usage.quota_bytes, 2_500_000_000);
  setLocalSessionUserId(USER_IDS.ADMIN);
  assert.equal((await digitalApi.setStorageQuota(brandOf(KITSUNE), null)).quota_bytes, 1_000_000_000);

  assert.equal(parseQuotaMb(' 2000 '), 2000);
  for (const bad of ['', '-5', '1.5', 'abc', '99999999']) assert.equal(typeof parseQuotaMb(bad), 'string', bad);
});

// ---------------------------------------------------------------------------
// Photo files
// ---------------------------------------------------------------------------
test('photo files: type checks, sizes and names', () => {
  const file = (name: string, type: string, size = 1000) => ({ name, type, size });
  const strict = { maxPhotoBytes: 50_000_000, optimize: false };
  assert.equal(rejectPhotoFile(file('a.JPG', ''), strict), null);
  assert.match(rejectPhotoFile(file('a.heic', 'image/heic'), strict)!, /JPG, PNG and WebP/);
  assert.match(rejectPhotoFile(file('a.svg', 'image/svg+xml'), strict)!, /JPG, PNG and WebP/);
  assert.match(rejectPhotoFile(file('a.jpg', 'image/jpeg', 60_000_000), strict)!, /50 MB.*Smart HD Optimize/);
  assert.equal(rejectPhotoFile(file('a.jpg', 'image/jpeg', 60_000_000), { ...strict, optimize: true }), null);
  assert.ok(rejectPhotoFile(file('a.webp', 'image/webp', 60_000_000), { ...strict, optimize: true }));

  assert.equal(sniffPhotoType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffPhotoType(new TextEncoder().encode('RIFF1234WEBPVP8 ')), 'image/webp');
  assert.equal(sniffPhotoType(new TextEncoder().encode('<svg xmlns=')), null);

  assert.deepEqual(fitWithin(9504, 6336, 6000), { width: 6000, height: 4000 });
  assert.deepEqual(fitWithin(800, 600, 1600), { width: 800, height: 600 });
  assert.equal(withExtension('shot.PNG', 'image/jpeg'), 'shot.jpg');
  assert.deepEqual(uniqueFilenames(['a.jpg', 'A.jpg', 'b.jpg', 'a.jpg']), ['a.jpg', 'A (2).jpg', 'b.jpg', 'a (3).jpg']);
  assert.equal(zipFilename('Kitsune: Ink', 'Fox/Shrine?'), 'Kitsune_ Ink - Fox_Shrine_.zip');
  assert.deepEqual(moveItem(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual([formatBytes(0), formatBytes(4_200_000), formatBytes(9_500_000_000)], ['0 KB', '4.2 MB', '9.50 GB']);
  assert.equal(hasTransparency(new Uint8ClampedArray([1, 2, 3, 255, 1, 2, 3, 254])), true);
  assert.equal(hasTransparency(new Uint8ClampedArray([1, 2, 3, 255])), false);
});

// ---------------------------------------------------------------------------
// Upload queue
// ---------------------------------------------------------------------------
const USAGE: StorageUsage = {
  used_bytes: 0,
  quota_bytes: 1_000_000_000,
  max_photo_bytes: 50_000_000,
  max_photos_per_album: 60,
};
const jpeg = (name: string) => new File(['x'], name, { type: 'image/jpeg' });
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

function queueWith(overrides: Partial<UploadQueueDeps['api']> = {}) {
  const log: string[] = [];
  let photoSeq = 0;
  let running = 0;
  let mostRunning = 0;
  const prepare = async (file: File): Promise<PreparedPhoto> => ({
    filename: file.name,
    mime_type: 'image/jpeg',
    master: new Blob(['master-bytes']),
    preview: new Blob(['preview']),
    width: 10,
    height: 10,
    optimized: false,
  });
  const queue = new PhotoUploadQueue('booth', 'album', {
    prepare,
    api: {
      startPhotoUpload: async (_booth, _album, photo) => {
        photoSeq += 1;
        log.push(`reserve ${photo.filename}`);
        const upload = { url: photo.filename, headers: {} };
        return { photo_id: `photo-${photoSeq}`, master_upload: upload, preview_upload: upload };
      },
      uploadFile: async (_upload, blob, options) => {
        running += 1;
        mostRunning = Math.max(mostRunning, running);
        options?.onProgress?.(blob.size / 2);
        await settled();
        running -= 1;
      },
      completePhotoUpload: async (_booth, _album, photoId) => {
        log.push(`complete ${photoId}`);
        return { album: { id: photoId } } as AlbumDetail;
      },
      deletePhoto: async (_booth, _album, photoId) => {
        log.push(`release ${photoId}`);
      },
      ...overrides,
    },
  });
  const finish = async () => {
    for (let i = 0; i < 200 && queue.isBusy(); i += 1) await settled();
    assert.equal(queue.isBusy(), false, 'queue still busy');
    return queue.getSnapshot();
  };
  return { queue, log, finish, mostRunning: () => mostRunning };
}

test('the upload queue sends every photo, at most three at a time', async () => {
  const { queue, log, finish, mostRunning } = queueWith();
  queue.add([1, 2, 3, 4, 5].map((n) => jpeg(`${n}.jpg`)), { optimize: false, usage: USAGE, photoCount: 0 });
  const { items, detail } = await finish();
  assert.deepEqual(items.map((i) => [i.status, i.progress]), Array(5).fill(['done', 1]));
  assert.ok(mostRunning() <= 3 && mostRunning() > 1);
  assert.equal(log.filter((l) => l.startsWith('complete')).length, 5);
  assert.equal(detail?.album.id, log.at(-1)!.replace('complete ', ''));
});

test('wrong files and photos past the album limit are refused before anything is sent', async () => {
  const { queue, log, finish } = queueWith();
  queue.add([jpeg('ok.jpg'), new File(['x'], 'notes.txt', { type: 'text/plain' }), jpeg('one-too-many.jpg')], {
    optimize: false,
    usage: USAGE,
    photoCount: 59,
  });
  const { items } = await finish();
  assert.deepEqual(items.map((i) => i.status), ['done', 'failed', 'failed']);
  assert.match(items[1].error!, /Only JPG/);
  assert.match(items[2].error!, /up to 60 photos/);
  assert.deepEqual(log.filter((l) => l.startsWith('reserve')), ['reserve ok.jpg']);
});

test('a full booth stops the waiting photos, and they can be retried', async () => {
  let full = true;
  const { queue, finish } = queueWith({
    startPhotoUpload: async (_booth, _album, photo) => {
      if (full) throw new ApiHttpError('Your booth is full.', 409);
      const upload = { url: photo.filename, headers: {} };
      return { photo_id: photo.filename, master_upload: upload, preview_upload: upload };
    },
  });
  queue.add(['1', '2', '3', '4'].map((n) => jpeg(`${n}.jpg`)), { optimize: false, usage: USAGE, photoCount: 0 });
  const blocked = await finish();
  assert.ok(blocked.items.every((i) => i.status === 'failed' && i.canRetry && i.error === 'Your booth is full.'));
  full = false;
  for (const item of blocked.items) queue.retry(item.key);
  assert.ok((await finish()).items.every((i) => i.status === 'done'));
});

test('a broken or cancelled upload gives its booked space back', async () => {
  const broken = queueWith({
    uploadFile: async () => {
      throw new ApiHttpError('No connection', 503);
    },
  });
  broken.queue.add([jpeg('a.jpg')], { optimize: false, usage: USAGE, photoCount: 0 });
  const failed = await broken.finish();
  assert.equal(failed.items[0].error, 'No connection');
  assert.deepEqual(broken.log, ['reserve a.jpg', 'release photo-1']);

  const cancelled = queueWith();
  cancelled.queue.add([jpeg('b.jpg')], { optimize: false, usage: USAGE, photoCount: 0 });
  while (cancelled.queue.getSnapshot().items[0]?.status !== 'uploading') await settled();
  cancelled.queue.remove(cancelled.queue.getSnapshot().items[0].key);
  for (let i = 0; i < 20; i += 1) await settled();
  assert.deepEqual(cancelled.queue.getSnapshot().items, []);
  assert.ok(cancelled.log.includes('release photo-1'));
  assert.equal(cancelled.log.some((l) => l.startsWith('complete')), false);
});

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------
test('Download All packs every photo with its own name and reports progress', async () => {
  const photos = ['a.jpg', 'a.jpg', 'b.png'].map((filename, i) => ({ id: `p${i}`, filename }));
  const labels: string[] = [];
  const zip = await zipPhotos(photos, {
    signal: new AbortController().signal,
    onProgress: (packed, total) => labels.push(zipProgressLabel(packed, total)),
    fetchPhoto: async (photo) => new TextEncoder().encode(`bytes of ${photo.id}`),
  });
  assert.equal(zip.type, 'application/zip');
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(
    Object.entries(files).map(([name, bytes]) => [name, new TextDecoder().decode(bytes)]),
    [
      ['a.jpg', 'bytes of p0'],
      ['a (2).jpg', 'bytes of p1'],
      ['b.png', 'bytes of p2'],
    ]
  );
  assert.deepEqual(labels.slice(0, 3), [1, 2, 3].map((n) => `Packing ${n} / 3 photos...`));
});

test('a cancelled or failed ZIP rejects instead of saving half an archive', async () => {
  const photos = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, filename: `${i}.jpg` }));
  const abort = new AbortController();
  let fetched = 0;
  await assert.rejects(
    zipPhotos(photos, {
      signal: abort.signal,
      onProgress: (packed) => packed === 2 && abort.abort(),
      fetchPhoto: async () => {
        fetched += 1;
        return new Uint8Array(1);
      },
    }),
    { name: 'AbortError' }
  );
  assert.ok(fetched <= 4);
  await assert.rejects(
    zipPhotos(photos, {
      signal: new AbortController().signal,
      onProgress: () => undefined,
      fetchPhoto: async (photo) => {
        if (photo.id === 'p3') throw new Error('offline');
        return new Uint8Array(1);
      },
    }),
    /offline/
  );
});

// ---------------------------------------------------------------------------
// Lightbox
// ---------------------------------------------------------------------------
test('lightbox zoom keeps the touched spot in place and never leaves the photo', () => {
  const stage = { width: 400, height: 800 };
  const photo = { width: 2000, height: 2000 }; // 400 x 400 on screen
  const zoomed = zoomAt(FIT_VIEW, { x: 100, y: 0 }, 3, photo, stage);
  assert.deepEqual(zoomed, { scale: 3, x: -200, y: 0 });
  assert.equal((100 - zoomed.x) / zoomed.scale, 100);
  assert.equal(zoomAt(FIT_VIEW, { x: 0, y: 0 }, 50, photo, stage).scale, MAX_SCALE);
  assert.deepEqual(zoomAt(zoomed, { x: 0, y: 0 }, 0.5, photo, stage), FIT_VIEW);
  assert.deepEqual(clampView({ scale: 3, x: 9999, y: -9999 }, photo, stage), { scale: 3, x: 400, y: -200 });
});

test('swipes and edge taps turn the page', () => {
  assert.equal(swipeStep(-90, 10, 400), 1);
  assert.equal(swipeStep(90, 10, 400), -1);
  assert.equal(swipeStep(-30, 2, 40), 1, 'a short flick counts');
  assert.equal(swipeStep(-30, 2, 400), 0);
  assert.equal(swipeStep(-90, 120, 200), 0, 'mostly vertical');
  assert.deepEqual([tapStep(-150, 400), tapStep(0, 400), tapStep(150, 400)], [-1, 0, 1]);
});

// ---------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------
test('My Collection opens on Photo Packs, or on Stamps when there are only stamps', () => {
  assert.equal(chooseCollectionTab(null, 2, 5), 'packs');
  assert.equal(chooseCollectionTab(null, 0, 5), 'stamps');
  assert.equal(chooseCollectionTab(null, 0, 0), 'packs');
  assert.equal(chooseCollectionTab(null, null, 5), 'packs');
  assert.equal(chooseCollectionTab('stamps', 2, 5), 'stamps');
  assert.equal(chooseCollectionTab('packs', 0, 5), 'packs');
});

test('My Collection shows pack cards and stamps across events', async () => {
  freshDemo(USER_IDS.BUYER_01);
  const packs = await digitalApi.getMyPhotoPacks();
  const dataset = loadClientDataset();
  const user = dataset.users.find((u) => u.id === USER_IDS.BUYER_01)!;
  const participants = dataset.event_participants.filter((p) => p.user_id === user.id);
  const { eventAlbums: albums } = computeGlobalProfileStats(user, dataset, participants, []);
  const stampCount = albums.reduce((sum, a) => sum + a.stamps.length, 0);
  const view = (tab: 'packs' | 'stamps', change = {}) =>
    markup(
      createElement(CollectionView, {
        tab,
        packs,
        albums,
        stampCount,
        error: null,
        onRetry: () => undefined,
        onTabChange: () => undefined,
        ...change,
      })
    );

  const packsHtml = view('packs');
  for (const text of ['Twilight Shrine: Fox Spirit', 'Kitsune Ink Studio', 'Comifuro Demo', '12 photos', 'Unlocked ']) {
    assert.ok(packsHtml.includes(text), text);
  }
  assert.ok(packsHtml.includes(`/collection/packs/${FOX.id}`));
  const stampsHtml = view('stamps');
  assert.ok(stampsHtml.includes('Creators Super Fest 2024') && stampsHtml.includes('Comifuro Demo'));
  assert.equal(stampsHtml.includes('Twilight Shrine'), false);
  assert.match(view('packs', { packs: [] }), /No photo packs yet/);
  assert.match(view('packs', { packs: null }), /Loading your photo packs/);
  assert.match(view('packs', { packs: null, error: 'Offline' }), /Offline.*Try again/);
});

test('the gallery shows previews only, with one button for the whole ZIP', async () => {
  freshDemo(USER_IDS.BUYER_01);
  const detail = await digitalApi.openPhotoPack(FOX.id);
  const noop = () => undefined;
  const html = markup(
    createElement(PackGallery, { detail, openPhotoId: null, onOpenPhoto: noop, onTurnPage: noop, onClosePhoto: noop })
  );
  assert.equal(html.match(/Open photo \d+ of 12/g)?.length, 12);
  assert.ok(html.includes('Download All (.zip)'));
  assert.equal(html.match(/<img /g)?.length, 12);
  // The first screenful loads at once, the rest when scrolled to.
  assert.equal(html.match(/loading="eager"/g)?.length, 9);
  assert.equal(html.match(/loading="lazy"/g)?.length, 3);
});

test('the receipt banner leads to My Collection and fades from the event page after a while', () => {
  const html = markup(createElement(PackUnlockedBanner, { titles: ['Fox Spirit'] })).replace(/&amp;/g, '&');
  assert.match(html, /Digital Pack Unlocked — Open My Collection →/);
  assert.match(html, /href="\/collection\?tab=packs"/);
  const sold = {
    status: 'completed' as const,
    created_at: '2026-01-01T10:00:00Z',
    items: [{ digital_album_id: 'a' } as never],
  };
  assert.equal(hasFreshPack([sold], Date.parse('2026-01-01T10:30:00Z')), true);
  assert.equal(hasFreshPack([sold], Date.parse('2026-01-02T10:30:00Z')), false);
  assert.equal(hasFreshPack([{ ...sold, status: 'voided' }], Date.parse('2026-01-01T10:30:00Z')), false);
});

test('seller screens: item type picker, storage meter, uploader and photo tools', async () => {
  freshDemo(ownerOf(KITSUNE));
  const { albums, usage } = await digitalApi.getBoothAlbums(brandOf(KITSUNE));
  const { photos, album } = await digitalApi.getAlbum(brandOf(KITSUNE), FOX.id);
  const noop = () => undefined;

  const fields = (item_type: 'physical' | 'digital', list = albums) =>
    markup(
      createElement(ItemTypeFields, {
        label: 'New item',
        value: { item_type, digital_album_id: null },
        albums: list,
        onChange: noop,
        onCreateAlbum: noop,
      })
    );
  for (const label of ['Physical', 'Digital Photo Pack', 'Physical + Digital Bundle']) {
    assert.ok(fields('physical').includes(`>${label}</option>`), label);
  }
  assert.equal(fields('physical').includes(FOX.title), false);
  assert.ok(fields('digital').includes(`${FOX.title} (12 photos)`));
  assert.ok(fields('digital', []).includes('Create a photo pack first'));

  assert.match(
    markup(createElement(StorageMeter, { label: 'Storage', usedBytes: 900_000_000, limitBytes: 1_000_000_000 })),
    /aria-valuenow="90".*bg-warning/
  );
  const dropzone = (photoCount: number) =>
    markup(
      createElement(PhotoDropzone, { usage, photoCount, optimize: false, onOptimizeChange: noop, onFiles: noop })
    );
  assert.match(dropzone(12), /48 of 60 places left/);
  assert.match(dropzone(12), /Smart HD Optimize \(4× faster upload &amp; 3× more albums\)/);
  assert.match(dropzone(12), /untouched originals/);
  assert.match(dropzone(60), /This album is full/);

  const list = markup(
    createElement(UploadList, {
      items: [
        { key: 1, name: 'a.jpg', status: 'uploading', sizeBytes: 1, progress: 0.42, error: null, canRetry: false },
        { key: 2, name: 'b.jpg', status: 'failed', sizeBytes: 1, progress: 0, error: 'Too big', canRetry: true },
      ],
      onRetry: noop,
      onRemove: noop,
      onClearFinished: noop,
    })
  );
  assert.match(list, /42%/);
  assert.match(list, /Retry b\.jpg/);

  const grid = markup(
    createElement(AlbumPhotoGrid, {
      photos,
      coverPhotoId: album.cover_photo_id,
      ownerCount: album.owner_count,
      busy: false,
      onReorder: noop,
      onCover: noop,
      onDelete: noop,
    })
  );
  assert.equal(grid.match(/aria-label="Delete /g)?.length, 12);
  assert.equal(grid.match(/is the cover"/g)?.length, 1);
  assert.match(markup(createElement(AlbumCard, { album, onOpen: noop })), /Sold as .*Twilight HD Photo Pack/);
});

test('the organizer sees the 9.5 GB total and a quota field per booth', async () => {
  freshDemo(USER_IDS.ADMIN);
  const overview = await digitalApi.getStorageOverview();
  const html = markup(createElement(StorageOverviewView, { overview, onSaveQuota: async () => undefined }));
  assert.match(html, /of 9\.50 GB/);
  assert.equal(html.match(/Quota for /g)?.length, overview.brands.length);
  assert.match(
    markup(createElement(OrganizerStoragePanel, { feedback: { toast: () => undefined, error: () => undefined } })),
    /Loading storage/
  );
});

test('reordering, choosing a cover and deleting change the album; packs in use cannot be deleted', async () => {
  freshDemo(ownerOf(KITSUNE));
  const before = await digitalApi.getAlbum(brandOf(KITSUNE), FOX.id);
  const ids = before.photos.map((p) => p.id);
  const reordered = await digitalApi.reorderPhotos(brandOf(KITSUNE), FOX.id, moveItem(ids, 11, 0));
  assert.equal(reordered.photos[0].id, ids[11]);
  const covered = await digitalApi.updateAlbum(brandOf(KITSUNE), FOX.id, { cover_photo_id: ids[3] });
  assert.equal(covered.album.cover_photo_id, ids[3]);

  // Buyers paid for these photos.
  await assert.rejects(digitalApi.deletePhoto(brandOf(KITSUNE), FOX.id, ids[3]), httpError(409));
  mutateLocalDataset((prev) => ({ next: { ...prev, digital_entitlements: [] }, result: null }));
  await digitalApi.deletePhoto(brandOf(KITSUNE), FOX.id, ids[3]);
  const after = await digitalApi.getAlbum(brandOf(KITSUNE), FOX.id);
  assert.equal(after.photos.length, 11);
  assert.equal(after.album.cover_photo_id, ids[11], 'the first photo takes over as cover');
  assert.ok(after.usage.used_bytes < before.usage.used_bytes);
  await assert.rejects(digitalApi.deleteAlbum(brandOf(KITSUNE), FOX.id), httpError(409));
});
