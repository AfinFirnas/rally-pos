/**
 * Demo Mode only: two sample photo packs, sold by Kitsune Ink Studio and
 * Starlight Cosplay Props and already bought by RizkyPratama.
 *
 * backend/sql/seed.sql has no twin of these rows on purpose: their files are
 * drawn in the browser (features/digital/demoPhotoArt.ts), so a real server
 * would have nothing to serve. Sales keep their seeded totals; two of them just
 * name what was bought.
 */
import type {
  DemoSeedDataset,
  DigitalAlbum,
  DigitalAlbumPhoto,
  DigitalTableName,
  TenantItem,
} from '../types/types';
import { makePrefixedUuid } from './seedBuilders';

export type DemoScene = 'shrine' | 'moon' | 'lanterns' | 'stage' | 'city' | 'stars';
export type DemoFraming = 'full' | 'half' | 'close' | 'wide';

/** How demoPhotoArt.ts draws one sample photo. */
export interface DemoShot {
  photoId: string;
  subject: 'fox' | 'knight';
  scene: DemoScene;
  palette: 'twilight' | 'ember' | 'bluehour' | 'jade' | 'neon' | 'rose';
  framing: DemoFraming;
  landscape: boolean;
  flip: boolean;
}

type ShotLine = [DemoScene, DemoShot['palette'], DemoFraming, ('landscape' | 'flip')?, 'flip'?];

const FOX_SHOTS: readonly ShotLine[] = [
  ['shrine', 'twilight', 'full'],
  ['moon', 'bluehour', 'half', 'flip'],
  ['lanterns', 'ember', 'half'],
  ['shrine', 'rose', 'wide', 'landscape'],
  ['moon', 'twilight', 'close'],
  ['lanterns', 'jade', 'full', 'flip'],
  ['shrine', 'bluehour', 'half'],
  ['moon', 'ember', 'wide', 'landscape', 'flip'],
  ['lanterns', 'twilight', 'close', 'flip'],
  ['shrine', 'ember', 'close'],
  ['moon', 'jade', 'full', 'flip'],
  ['lanterns', 'rose', 'wide', 'landscape'],
];

const KNIGHT_SHOTS: readonly ShotLine[] = [
  ['stars', 'neon', 'full'],
  ['stage', 'bluehour', 'half', 'flip'],
  ['city', 'neon', 'wide', 'landscape'],
  ['stars', 'rose', 'close'],
  ['stage', 'ember', 'full', 'flip'],
  ['city', 'twilight', 'half'],
  ['stars', 'bluehour', 'wide', 'landscape', 'flip'],
  ['stage', 'neon', 'half'],
];

const toShots = (lines: readonly ShotLine[], subject: DemoShot['subject'], firstId: number): DemoShot[] =>
  lines.map(([scene, palette, framing, ...flags], index) => ({
    photoId: makePrefixedUuid('71000000', firstId + index),
    subject,
    scene,
    palette,
    framing,
    landscape: flags.includes('landscape'),
    flip: flags.includes('flip'),
  }));

interface DemoPack {
  brandId: string;
  album: Pick<DigitalAlbum, 'id' | 'title' | 'description'>;
  /** Camera-style file names: KITSUNE_0412.jpg, ... */
  filePrefix: string;
  firstFile: number;
  shots: DemoShot[];
  items: Array<Pick<TenantItem, 'id' | 'item_name' | 'price_idr' | 'sort_order' | 'item_type'>>;
  /** RizkyPratama's seeded sale that contained the pack: [catalog item, name, price] lines. */
  sale: { id: string; lines: Array<[string, string, number]> };
}

const itemId = (index: number) => makePrefixedUuid('50000000', index);

const PACKS: readonly DemoPack[] = [
  {
    brandId: makePrefixedUuid('31000000', 1),
    album: {
      id: makePrefixedUuid('70000000', 1),
      title: 'Twilight Shrine: Fox Spirit',
      description: 'Golden hour to full moon at the old torii gate. 12 retouched photos in full resolution.',
    },
    filePrefix: 'KITSUNE',
    firstFile: 412,
    shots: toShots(FOX_SHOTS, 'fox', 101),
    items: [
      { id: itemId(104), item_name: 'Twilight HD Photo Pack', price_idr: 100_000, sort_order: 4, item_type: 'digital' },
      { id: itemId(105), item_name: 'Photobook + HD Album', price_idr: 220_000, sort_order: 5, item_type: 'bundle' },
    ],
    sale: {
      id: makePrefixedUuid('60000000', 101),
      lines: [
        [itemId(102), 'Fox Spirit Artbook', 150_000],
        [itemId(104), 'Twilight HD Photo Pack', 100_000],
      ],
    },
  },
  {
    brandId: makePrefixedUuid('31000000', 4),
    album: {
      id: makePrefixedUuid('70000000', 2),
      title: 'Starlight Knight: Night Watch',
      description: 'LED armor, foam blades and far too much fog machine. 8 photos.',
    },
    filePrefix: 'STARLIGHT',
    firstFile: 77,
    shots: toShots(KNIGHT_SHOTS, 'knight', 201),
    items: [
      { id: itemId(404), item_name: 'Night Watch Photo Pack', price_idr: 105_000, sort_order: 4, item_type: 'digital' },
    ],
    sale: {
      id: makePrefixedUuid('60000000', 104),
      lines: [
        [itemId(402), 'Wig Care Kit', 95_000],
        [itemId(404), 'Night Watch Photo Pack', 105_000],
      ],
    },
  },
];

export const DEMO_SHOTS: ReadonlyMap<string, DemoShot> = new Map(
  PACKS.flatMap((pack) => pack.shots).map((shot) => [shot.photoId, shot])
);

/** Full-size dimensions of a sample photo. */
export const demoShotSize = (shot: DemoShot) =>
  shot.landscape ? { width: 3600, height: 2400 } : { width: 2400, height: 3600 };

// Close to what demoPhotoArt.ts produces, so the storage meter tells the truth.
const MASTER_BYTES = 340_000;
const PREVIEW_BYTES = 12_000;

/**
 * Adds the sample packs to a Demo Mode dataset: the fresh seed, or a store that
 * was saved before Phase 17b (where the seller may have changed things already).
 */
export function withDemoPhotoPacks(ds: Omit<DemoSeedDataset, DigitalTableName>): DemoSeedDataset {
  const next: DemoSeedDataset = {
    ...ds,
    digital_albums: [],
    digital_album_photos: [],
    digital_entitlements: [],
    brand_storage_quotas: [],
  };

  for (const pack of PACKS) {
    const brand = ds.tenants.find((t) => t.id === pack.brandId);
    if (!brand) continue;
    const at = brand.updated_at;
    next.digital_albums.push({
      ...pack.album,
      tenant_id: brand.id,
      cover_photo_id: pack.shots[0].photoId,
      created_at: at,
      updated_at: at,
    });
    next.digital_album_photos.push(
      ...pack.shots.map(
        (shot, index): DigitalAlbumPhoto => ({
          id: shot.photoId,
          album_id: pack.album.id,
          filename: `${pack.filePrefix}_${String(pack.firstFile + index * 3).padStart(4, '0')}.jpg`,
          mime_type: 'image/jpeg',
          master_size_bytes: MASTER_BYTES,
          preview_size_bytes: PREVIEW_BYTES,
          ...demoShotSize(shot),
          sort_order: index + 1,
          uploaded_at: at,
          created_at: at,
        })
      )
    );
    const known = new Set(next.tenant_items.map((i) => i.id));
    next.tenant_items = [
      ...next.tenant_items,
      ...pack.items
        .filter((item) => !known.has(item.id))
        .map((item) => ({
          ...item,
          tenant_id: brand.id,
          digital_album_id: pack.album.id,
          is_active: true,
          created_at: at,
        })),
    ];
    unlockForDemoBuyer(next, pack);
  }
  return next;
}

/** Itemize the seeded sale and unlock its pack, unless that sale was voided or changed. */
function unlockForDemoBuyer(ds: DemoSeedDataset, pack: DemoPack): void {
  const sale = ds.transactions.find((tx) => tx.id === pack.sale.id);
  const buyer = sale && ds.event_participants.find((p) => p.id === sale.participant_id);
  const total = pack.sale.lines.reduce((sum, [, , price]) => sum + price, 0);
  if (!sale || !buyer || sale.status !== 'completed' || sale.actual_amount_idr !== total) return;

  const digitalItems = new Set(pack.items.map((i) => i.id));
  const items = pack.sale.lines.map(([catalogId, name, price], index) => ({
    id: sale.items[index]?.id ?? makePrefixedUuid('62000000', Number(sale.id.slice(-4)) * 10 + index),
    transaction_id: sale.id,
    tenant_item_id: catalogId,
    item_name_snapshot: name,
    unit_price_idr: price,
    quantity: 1,
    subtotal_idr: price,
    digital_album_id: digitalItems.has(catalogId) ? pack.album.id : null,
    created_at: sale.created_at,
  }));
  ds.transactions = ds.transactions.map((tx) => (tx === sale ? { ...tx, items } : tx));
  ds.digital_entitlements.push({
    id: makePrefixedUuid('72000000', Number(sale.id.slice(-4))),
    user_id: buyer.user_id,
    album_id: pack.album.id,
    booth_id: sale.tenant_event_id,
    event_id: sale.event_id,
    transaction_id: sale.id,
    granted_at: sale.created_at,
    revoked_at: null,
  });
}
