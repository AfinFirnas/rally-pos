import type {
  BoothSupporterPerk,
  DemoSeedDataset,
  Event,
  EventChatMessage,
  Tenant,
  TenantItem,
  TicketUid,
  UserRecord,
} from '../types/types';
import {
  buildDemoSeedDataset,
  makePrefixedUuid,
  makeSeedTx,
  makeStampSvgDataUri,
  type ParticipantBlueprint,
  type SeedFanmeet,
  type SeedProfile,
  type SeedTxBlueprint,
  type TenantBlueprint,
} from './seedBuilders';
import { verifySeedDatasetIntegrity } from './seedIntegrity';
import { withDemoPhotoPacks } from './seedPhotoPacks';

// ============================================================================
// DETERMINISTIC TIMESTAMPS & UUIDs (kept 1:1 in sync with backend/sql/seed.sql)
// ============================================================================

const BASE_TIME_MS = new Date('2025-05-17T10:00:00.000Z').getTime();
const isoAtOffsetMinutes = (minutesOffset: number): string =>
  new Date(BASE_TIME_MS + minutesOffset * 60_000).toISOString();

const ARCHIVED_BASE_MS = new Date('2024-11-16T09:00:00.000Z').getTime();
const archivedIsoAtMinutes = (minutesOffset: number): string =>
  new Date(ARCHIVED_BASE_MS + minutesOffset * 60_000).toISOString();

export const EVENT_IDS = {
  ARCHIVED_CSF: '10000000-0000-4000-8000-000000000001',
  ACTIVE_COMIFURO: '10000000-0000-4000-8000-000000000002',
} as const;

export const USER_IDS = {
  ADMIN: '20000000-0000-4000-8000-000000000001',
  MERCHANT_01: '20000000-0000-4000-8000-000000000101',
  MERCHANT_02: '20000000-0000-4000-8000-000000000102',
  MERCHANT_03: '20000000-0000-4000-8000-000000000103',
  MERCHANT_04: '20000000-0000-4000-8000-000000000104',
  MERCHANT_05: '20000000-0000-4000-8000-000000000105',
  MERCHANT_06: '20000000-0000-4000-8000-000000000106',
  MERCHANT_07: '20000000-0000-4000-8000-000000000107',
  MERCHANT_08: '20000000-0000-4000-8000-000000000108',
  BUYER_01: '20000000-0000-4000-8000-000000000201',
  BUYER_02: '20000000-0000-4000-8000-000000000202',
  BUYER_03: '20000000-0000-4000-8000-000000000203',
  BUYER_04: '20000000-0000-4000-8000-000000000204',
  BUYER_05: '20000000-0000-4000-8000-000000000205',
  BUYER_06: '20000000-0000-4000-8000-000000000206',
  BUYER_07: '20000000-0000-4000-8000-000000000207',
  BUYER_08: '20000000-0000-4000-8000-000000000208',
  BUYER_09: '20000000-0000-4000-8000-000000000209',
  BUYER_10: '20000000-0000-4000-8000-000000000210',
  BUYER_11: '20000000-0000-4000-8000-000000000211',
  BUYER_12: '20000000-0000-4000-8000-000000000212',
  BUYER_13: '20000000-0000-4000-8000-000000000213',
  BUYER_14: '20000000-0000-4000-8000-000000000214',
  BUYER_15: '20000000-0000-4000-8000-000000000215',
} as const;

const ARCHIVED_TENANT_IDS = {
  AT01: '30000000-0000-4000-8000-000000000001',
  AT02: '30000000-0000-4000-8000-000000000002',
} as const;

export const TENANT_EVENT_IDS = {
  T01: '30000000-0000-4000-8000-000000000101',
  T02: '30000000-0000-4000-8000-000000000102',
  T03: '30000000-0000-4000-8000-000000000103',
  T04: '30000000-0000-4000-8000-000000000104',
  T05: '30000000-0000-4000-8000-000000000105',
  T06: '30000000-0000-4000-8000-000000000106',
  T07: '30000000-0000-4000-8000-000000000107',
  T08: '30000000-0000-4000-8000-000000000108',
} as const;

const ARCHIVED_PARTICIPANT_IDS = {
  AP01: '40000000-0000-4000-8000-000000000001',
  AP02: '40000000-0000-4000-8000-000000000002',
  AP03: '40000000-0000-4000-8000-000000000003',
} as const;

export const PARTICIPANT_IDS = {
  P01: '40000000-0000-4000-8000-000000000201',
  P02: '40000000-0000-4000-8000-000000000202',
  P03: '40000000-0000-4000-8000-000000000203',
  P04: '40000000-0000-4000-8000-000000000204',
  P05: '40000000-0000-4000-8000-000000000205',
  P06: '40000000-0000-4000-8000-000000000206',
  P07: '40000000-0000-4000-8000-000000000207',
  P08: '40000000-0000-4000-8000-000000000208',
  P09: '40000000-0000-4000-8000-000000000209',
  P10: '40000000-0000-4000-8000-000000000210',
  P11: '40000000-0000-4000-8000-000000000211',
  P12: '40000000-0000-4000-8000-000000000212',
  P13: '40000000-0000-4000-8000-000000000213',
  P14: '40000000-0000-4000-8000-000000000214',
  P15: '40000000-0000-4000-8000-000000000215',
} as const;

export const BRAND_IDS = {
  KITSUNE: makePrefixedUuid('31000000', 1),
  PIXEL_NEKO: makePrefixedUuid('31000000', 2),
  MECHA_FORGE: makePrefixedUuid('31000000', 3),
  STARLIGHT: makePrefixedUuid('31000000', 4),
  MATCHA_MANGA: makePrefixedUuid('31000000', 5),
  SHIBUYA_VINYL: makePrefixedUuid('31000000', 6),
  CHIBI_CHARM: makePrefixedUuid('31000000', 7),
  RETRO_ARCADE: makePrefixedUuid('31000000', 8),
  EVENT_HQ: makePrefixedUuid('31000000', 99),
} as const;

/** Synthetic static EMVCo QRIS (valid CRC-16) for Kitsune Ink Studio Demo Mode. */
export const DEMO_STATIC_QRIS_PAYLOAD =
  '00020101021126620016ID.RALLYPOS.DEMO01189360000000000000010209RPDEMOA010303UMI51440014ID.CO.QRIS.WWW0215ID10250000000010303UMI5204594553033605802ID5918KITSUNE INK STUDIO6007JAKARTA61051011062070703A0163047A2D';

const SEED_EVENTS: Event[] = [
  {
    id: EVENT_IDS.ARCHIVED_CSF,
    name: 'Creators Super Fest 2024',
    description:
      'Jakarta flagship creator exhibition & cosplay rally (Archived historical standings).',
    status: 'archived',
    check_in_mode: 'open',
    min_stamp_spend_idr: 25000,
    admin_void_pin: '882024',
    cold_bounty_multiplier: 1.25,
    hidden_bounty_bonus_idr: 25000,
    venue_zones: ['Main Stage', 'Creator Alley', 'Cosplay Zone'],
    meetup_locations: ['Main Stage', 'Photo Zone A', 'Cosplay Lounge', 'Food Court'],
    event_date: archivedIsoAtMinutes(0),
    start_date: '2024-11-16',
    end_date: '2024-11-17',
    event_time: '10:00 – 20:00 WIB',
    venue_location: 'JIExpo Kemayoran, Hall C, Jakarta',
    started_at: archivedIsoAtMinutes(0),
    ended_at: archivedIsoAtMinutes(600),
    created_by: USER_IDS.ADMIN,
    created_at: archivedIsoAtMinutes(-1440),
    updated_at: archivedIsoAtMinutes(600),
  },
  {
    id: EVENT_IDS.ACTIVE_COMIFURO,
    name: 'Comifuro Demo',
    description:
      'Live doujin, illustration, cosplay & indie merch rally with booth stamps and a Rupiah leaderboard.',
    status: 'active',
    // Wristbands only: visitors join by buying, no ticket code needed.
    check_in_mode: 'open',
    min_stamp_spend_idr: 20000,
    admin_void_pin: '123456',
    cold_bounty_multiplier: 1.25,
    hidden_bounty_bonus_idr: 25000,
    venue_zones: ['Main Stage', 'Photo Zone A', 'Photo Zone B', 'Cosplay Lounge', 'Food Court'],
    meetup_locations: ['Main Stage', 'Photo Zone A', 'Cosplay Lounge', 'Food Court'],
    event_date: isoAtOffsetMinutes(0),
    start_date: '2026-12-05',
    end_date: '2026-12-06',
    event_time: '10:00 – 18:00 WIB',
    venue_location: 'ICE BSD City, Hall 5–7, Tangerang',
    started_at: isoAtOffsetMinutes(0),
    ended_at: null,
    created_by: USER_IDS.ADMIN,
    created_at: isoAtOffsetMinutes(-2880),
    updated_at: isoAtOffsetMinutes(180),
  },
];

const futureIsoMinutes = (minutes: number): string =>
  new Date(Date.now() + minutes * 60_000).toISOString();

const PARTICIPANT_BLUEPRINTS: ParticipantBlueprint[] = [
  { id: ARCHIVED_PARTICIPANT_IDS.AP01, event_id: EVENT_IDS.ARCHIVED_CSF, user_id: USER_IDS.BUYER_01, qr_code: 'EV-CSF91K', created_at: archivedIsoAtMinutes(5) },
  { id: ARCHIVED_PARTICIPANT_IDS.AP02, event_id: EVENT_IDS.ARCHIVED_CSF, user_id: USER_IDS.BUYER_02, qr_code: 'EV-CSF48M', created_at: archivedIsoAtMinutes(10) },
  { id: ARCHIVED_PARTICIPANT_IDS.AP03, event_id: EVENT_IDS.ARCHIVED_CSF, user_id: USER_IDS.BUYER_04, qr_code: 'EV-CSF27P', created_at: archivedIsoAtMinutes(15) },
  { id: PARTICIPANT_IDS.P01, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_01, qr_code: 'EV-9X4K2M', created_at: isoAtOffsetMinutes(5) },
  { id: PARTICIPANT_IDS.P02, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_02, qr_code: 'EV-7P3W8N', created_at: isoAtOffsetMinutes(7) },
  { id: PARTICIPANT_IDS.P03, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_03, qr_code: 'EV-5H8Q4R', created_at: isoAtOffsetMinutes(9) },
  { id: PARTICIPANT_IDS.P04, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_04, qr_code: 'EV-3M6V9T', created_at: isoAtOffsetMinutes(12) },
  { id: PARTICIPANT_IDS.P05, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_05, qr_code: 'EV-8K2J7C', created_at: isoAtOffsetMinutes(14) },
  { id: PARTICIPANT_IDS.P06, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_06, qr_code: 'EV-4D9F5B', created_at: isoAtOffsetMinutes(18) },
  { id: PARTICIPANT_IDS.P07, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_07, qr_code: 'EV-6Z2X9Y', created_at: isoAtOffsetMinutes(20) },
  { id: PARTICIPANT_IDS.P08, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_08, qr_code: 'EV-2L7N4G', created_at: isoAtOffsetMinutes(24) },
  { id: PARTICIPANT_IDS.P09, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_09, qr_code: 'EV-9W5S3E', created_at: isoAtOffsetMinutes(28) },
  { id: PARTICIPANT_IDS.P10, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_10, qr_code: 'EV-4R8T6U', created_at: isoAtOffsetMinutes(32) },
  { id: PARTICIPANT_IDS.P11, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_11, qr_code: 'EV-7B3C5V', created_at: isoAtOffsetMinutes(36) },
  { id: PARTICIPANT_IDS.P12, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_12, qr_code: 'EV-5G9H2J', created_at: isoAtOffsetMinutes(40) },
  { id: PARTICIPANT_IDS.P13, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_13, qr_code: 'EV-8P4M6K', created_at: isoAtOffsetMinutes(45) },
  { id: PARTICIPANT_IDS.P14, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_14, qr_code: 'EV-3N7Y5Q', created_at: isoAtOffsetMinutes(50) },
  { id: PARTICIPANT_IDS.P15, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.BUYER_15, qr_code: 'EV-6T2W8D', created_at: isoAtOffsetMinutes(55) },
];

const TENANT_BLUEPRINTS: TenantBlueprint[] = [
  { id: ARCHIVED_TENANT_IDS.AT01, event_id: EVENT_IDS.ARCHIVED_CSF, user_id: USER_IDS.MERCHANT_01, booth_number: 'AA-01', booth_name: 'Kitsune Ink Studio', description: 'Original fox-spirit artbooks, holo prints & enamel pins.', stamp_image_url: makeStampSvgDataUri('KITSUNE', '#7C3AED', '#FDE047', '🦊'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: archivedIsoAtMinutes(-60) },
  { id: ARCHIVED_TENANT_IDS.AT02, event_id: EVENT_IDS.ARCHIVED_CSF, user_id: USER_IDS.MERCHANT_02, booth_number: 'AA-08', booth_name: 'Pixel Neko Merch', description: 'Retro pixel keychains, deskmats & apparel.', stamp_image_url: makeStampSvgDataUri('PIXEL NEKO', '#0F766E', '#5EEAD4', '🐱'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: archivedIsoAtMinutes(-60) },
  { id: TENANT_EVENT_IDS.T01, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_01, booth_number: 'A-01', booth_name: 'Kitsune Ink Studio', description: 'Hand-foiled artbooks, shikishi boards & limited holo sticker packs.', stamp_image_url: makeStampSvgDataUri('KITSUNE', '#7C3AED', '#FDE047', '🦊'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T02, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_02, booth_number: 'A-04', booth_name: 'Pixel Neko Merch', description: 'Pixel-art acrylic standees, XL mousepads & oversized cotton tees.', stamp_image_url: makeStampSvgDataUri('PIXEL NEKO', '#0F766E', '#5EEAD4', '🐱'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T03, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_03, booth_number: 'B-07', booth_name: 'Mecha Forge Workshop', description: '3D-printed mecha busts, resin model kits & metallic decals.', stamp_image_url: makeStampSvgDataUri('MECHA', '#1E3A8A', '#60A5FA', '🤖'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: true, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T04, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_04, booth_number: 'B-12', booth_name: 'Starlight Cosplay Props', description: 'EVA-foam cosplay swords, LED hairpins & wig styling kits.', stamp_image_url: makeStampSvgDataUri('STARLIGHT', '#BE185D', '#F9A8D4', '⚔️'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T05, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_05, booth_number: 'C-03', booth_name: 'Matcha & Manga Cafe', description: 'Cold-whisked Uji matcha, dorayaki & cozy manga zines.', stamp_image_url: makeStampSvgDataUri('MATCHA', '#15803D', '#BEF264', '🍵'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: true, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T06, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_06, booth_number: 'C-09', booth_name: 'Shibuya Vinyl & Pins', description: 'City-pop cassette tapes, anisong vinyls & hard-enamel badges.', stamp_image_url: makeStampSvgDataUri('SHIBUYA', '#B45309', '#FDE68A', '💿'), is_cold_bounty: true, cold_bounty_expires_at: futureIsoMinutes(28), cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T07, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_07, booth_number: 'D-02', booth_name: 'Chibi Charm Atelier', description: 'Shaker keychains, holographic photocard holders & washi tapes.', stamp_image_url: makeStampSvgDataUri('CHIBI', '#9333EA', '#F5D0FE', '🎀'), is_cold_bounty: true, cold_bounty_expires_at: futureIsoMinutes(28), cold_bounty_multiplier: 1.25, is_hidden_bounty: true, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
  { id: TENANT_EVENT_IDS.T08, event_id: EVENT_IDS.ACTIVE_COMIFURO, user_id: USER_IDS.MERCHANT_08, booth_number: 'D-15', booth_name: 'Retro Arcade Prints', description: 'Riso-printed game posters, CRT pixel zines & cartridge pins.', stamp_image_url: makeStampSvgDataUri('ARCADE', '#334155', '#38BDF8', '🕹️'), is_cold_bounty: false, cold_bounty_expires_at: null, cold_bounty_multiplier: 1.25, is_hidden_bounty: false, hidden_bounty_bonus_idr: 25000, created_at: isoAtOffsetMinutes(-60) },
];

const BRAND_ID_BY_OWNER = new Map<string, string>([
  [USER_IDS.MERCHANT_01, BRAND_IDS.KITSUNE],
  [USER_IDS.MERCHANT_02, BRAND_IDS.PIXEL_NEKO],
  [USER_IDS.MERCHANT_03, BRAND_IDS.MECHA_FORGE],
  [USER_IDS.MERCHANT_04, BRAND_IDS.STARLIGHT],
  [USER_IDS.MERCHANT_05, BRAND_IDS.MATCHA_MANGA],
  [USER_IDS.MERCHANT_06, BRAND_IDS.SHIBUYA_VINYL],
  [USER_IDS.MERCHANT_07, BRAND_IDS.CHIBI_CHARM],
  [USER_IDS.MERCHANT_08, BRAND_IDS.RETRO_ARCADE],
]);

const QRIS_PAYLOAD_BY_BRAND = new Map<string, string>([
  [BRAND_IDS.KITSUNE, DEMO_STATIC_QRIS_PAYLOAD],
]);

const ORGANIZER_BRAND: Tenant = {
  id: BRAND_IDS.EVENT_HQ,
  owner_user_id: USER_IDS.ADMIN,
  brand_name: 'Event HQ Organizer',
  description: 'Official organizer command account.',
  default_stamp_image_url: null,
  created_at: archivedIsoAtMinutes(-2880),
  updated_at: archivedIsoAtMinutes(-2880),
};

const itemId = (index: number): string => makePrefixedUuid('50000000', index);
const ACTIVE_ITEM_TIME = isoAtOffsetMinutes(-30);
const ARCHIVED_ITEM_TIME = archivedIsoAtMinutes(-30);

const SEED_ITEM_BLUEPRINTS: TenantItem[] = [
  { id: itemId(1), tenant_id: ARCHIVED_TENANT_IDS.AT01, item_name: 'Shikishi Print', price_idr: 75000, sort_order: 1, is_active: true, created_at: ARCHIVED_ITEM_TIME },
  { id: itemId(2), tenant_id: ARCHIVED_TENANT_IDS.AT02, item_name: 'Pixel Deskmat', price_idr: 165000, sort_order: 1, is_active: true, created_at: ARCHIVED_ITEM_TIME },
  { id: itemId(101), tenant_id: TENANT_EVENT_IDS.T01, item_name: 'Holo Sticker Pack', price_idr: 25000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(102), tenant_id: TENANT_EVENT_IDS.T01, item_name: 'Fox Spirit Artbook', price_idr: 150000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(103), tenant_id: TENANT_EVENT_IDS.T01, item_name: 'Foil A3 Poster', price_idr: 65000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(201), tenant_id: TENANT_EVENT_IDS.T02, item_name: 'Pixel Keychain', price_idr: 30000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(202), tenant_id: TENANT_EVENT_IDS.T02, item_name: 'Acrylic Standee', price_idr: 85000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(203), tenant_id: TENANT_EVENT_IDS.T02, item_name: 'Neko Oversized Tee', price_idr: 180000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(301), tenant_id: TENANT_EVENT_IDS.T03, item_name: 'Metallic Decal Sheet', price_idr: 35000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(302), tenant_id: TENANT_EVENT_IDS.T03, item_name: 'Chibi Mecha Bust', price_idr: 150000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(303), tenant_id: TENANT_EVENT_IDS.T03, item_name: 'Collector Resin Kit', price_idr: 300000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(401), tenant_id: TENANT_EVENT_IDS.T04, item_name: 'LED Star Hairpin', price_idr: 45000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(402), tenant_id: TENANT_EVENT_IDS.T04, item_name: 'Wig Care Kit', price_idr: 95000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(403), tenant_id: TENANT_EVENT_IDS.T04, item_name: 'EVA Foam Sword', price_idr: 240000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(501), tenant_id: TENANT_EVENT_IDS.T05, item_name: 'Iced Uji Matcha', price_idr: 40000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(502), tenant_id: TENANT_EVENT_IDS.T05, item_name: 'Dorayaki Box (3pcs)', price_idr: 55000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(503), tenant_id: TENANT_EVENT_IDS.T05, item_name: 'Indie Manga Anthology', price_idr: 120000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(601), tenant_id: TENANT_EVENT_IDS.T06, item_name: 'Enamel Badge', price_idr: 50000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(602), tenant_id: TENANT_EVENT_IDS.T06, item_name: 'City-Pop Cassette', price_idr: 110000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(603), tenant_id: TENANT_EVENT_IDS.T06, item_name: 'Anisong LP Bundle', price_idr: 200000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(701), tenant_id: TENANT_EVENT_IDS.T07, item_name: 'Holo Washi Tape', price_idr: 25000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(702), tenant_id: TENANT_EVENT_IDS.T07, item_name: 'Shaker Keychain', price_idr: 60000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(703), tenant_id: TENANT_EVENT_IDS.T07, item_name: 'Full Charm Set', price_idr: 120000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(801), tenant_id: TENANT_EVENT_IDS.T08, item_name: 'Cartridge Pin', price_idr: 35000, sort_order: 1, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(802), tenant_id: TENANT_EVENT_IDS.T08, item_name: 'CRT Pixel Zine', price_idr: 80000, sort_order: 2, is_active: true, created_at: ACTIVE_ITEM_TIME },
  { id: itemId(803), tenant_id: TENANT_EVENT_IDS.T08, item_name: 'Riso Arcade Bundle', price_idr: 200000, sort_order: 3, is_active: true, created_at: ACTIVE_ITEM_TIME },
];

const SEED_TX_BLUEPRINTS: SeedTxBlueprint[] = [
  // Archived Event (Creators Super Fest 2024)
  makeSeedTx({ seq: 1, clientTxId: 'SEED-CSF-001', eventId: EVENT_IDS.ARCHIVED_CSF, participantId: ARCHIVED_PARTICIPANT_IDS.AP01, tenantId: ARCHIVED_TENANT_IDS.AT01, actual: 225000, items: [{ item_name: 'Shikishi Print', quantity: 3, unit_price_idr: 75000 }], createdAt: archivedIsoAtMinutes(60) }),
  makeSeedTx({ seq: 2, clientTxId: 'SEED-CSF-002', eventId: EVENT_IDS.ARCHIVED_CSF, participantId: ARCHIVED_PARTICIPANT_IDS.AP02, tenantId: ARCHIVED_TENANT_IDS.AT02, actual: 165000, items: [{ item_name: 'Pixel Deskmat', quantity: 1, unit_price_idr: 165000 }], createdAt: archivedIsoAtMinutes(90) }),
  makeSeedTx({ seq: 3, clientTxId: 'SEED-CSF-003', eventId: EVENT_IDS.ARCHIVED_CSF, participantId: ARCHIVED_PARTICIPANT_IDS.AP03, tenantId: ARCHIVED_TENANT_IDS.AT01, actual: 150000, leaderboard: 187500, multiplier: 1.25, items: [{ item_name: 'Shikishi Print', quantity: 2, unit_price_idr: 75000 }], createdAt: archivedIsoAtMinutes(115) }),

  // Active Event: Comifuro Demo (P01..P14)
  makeSeedTx({ seq: 101, clientTxId: 'SEED-CF-101', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T01, actual: 250000, createdAt: isoAtOffsetMinutes(20) }),
  makeSeedTx({ seq: 102, clientTxId: 'SEED-CF-102', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T02, actual: 180000, items: [{ item_name: 'Neko Oversized Tee', quantity: 1, unit_price_idr: 180000 }], createdAt: isoAtOffsetMinutes(34) }),
  makeSeedTx({ seq: 103, clientTxId: 'SEED-CF-103', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T03, actual: 300000, leaderboard: 400000, multiplier: 1.25, hiddenBounty: true, hiddenBountyBonus: 25000, items: [{ item_name: 'Collector Resin Kit', quantity: 1, unit_price_idr: 300000 }], createdAt: isoAtOffsetMinutes(48) }),
  makeSeedTx({ seq: 104, clientTxId: 'SEED-CF-104', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T04, actual: 200000, leaderboard: 250000, multiplier: 1.25, createdAt: isoAtOffsetMinutes(62) }),
  makeSeedTx({ seq: 105, clientTxId: 'SEED-CF-105', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T05, actual: 120000, leaderboard: 150000, multiplier: 1.25, items: [{ item_name: 'Indie Manga Anthology', quantity: 1, unit_price_idr: 120000 }], createdAt: isoAtOffsetMinutes(75) }),
  makeSeedTx({ seq: 106, clientTxId: 'SEED-CF-106', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T06, actual: 160000, leaderboard: 240000, multiplier: 1.5, createdAt: isoAtOffsetMinutes(88) }),
  makeSeedTx({ seq: 107, clientTxId: 'SEED-CF-107', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P01, tenantId: TENANT_EVENT_IDS.T07, actual: 100000, leaderboard: 150000, multiplier: 1.5, createdAt: isoAtOffsetMinutes(102) }),

  makeSeedTx({ seq: 201, clientTxId: 'SEED-CF-201', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P02, tenantId: TENANT_EVENT_IDS.T01, actual: 320000, createdAt: isoAtOffsetMinutes(22) }),
  makeSeedTx({ seq: 202, clientTxId: 'SEED-CF-202', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P02, tenantId: TENANT_EVENT_IDS.T02, actual: 240000, createdAt: isoAtOffsetMinutes(40) }),
  makeSeedTx({ seq: 203, clientTxId: 'SEED-CF-203', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P02, tenantId: TENANT_EVENT_IDS.T04, actual: 280000, leaderboard: 350000, multiplier: 1.25, createdAt: isoAtOffsetMinutes(55) }),
  makeSeedTx({ seq: 204, clientTxId: 'SEED-CF-204', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P02, tenantId: TENANT_EVENT_IDS.T05, actual: 160000, leaderboard: 200000, multiplier: 1.25, createdAt: isoAtOffsetMinutes(82) }),
  makeSeedTx({ seq: 205, clientTxId: 'SEED-CF-205', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P02, tenantId: TENANT_EVENT_IDS.T08, actual: 200000, leaderboard: 250000, multiplier: 1.25, items: [{ item_name: 'Riso Arcade Bundle', quantity: 1, unit_price_idr: 200000 }], createdAt: isoAtOffsetMinutes(108) }),

  makeSeedTx({ seq: 301, clientTxId: 'SEED-CF-301', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P03, tenantId: TENANT_EVENT_IDS.T01, actual: 150000, items: [{ item_name: 'Fox Spirit Artbook', quantity: 1, unit_price_idr: 150000 }], createdAt: isoAtOffsetMinutes(25) }),
  makeSeedTx({ seq: 302, clientTxId: 'SEED-CF-302', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P03, tenantId: TENANT_EVENT_IDS.T02, actual: 220000, createdAt: isoAtOffsetMinutes(42) }),
  makeSeedTx({ seq: 303, clientTxId: 'SEED-CF-303', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P03, tenantId: TENANT_EVENT_IDS.T03, actual: 400000, leaderboard: 500000, multiplier: 1.25, createdAt: isoAtOffsetMinutes(64) }),
  makeSeedTx({ seq: 304, clientTxId: 'SEED-CF-304', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P03, tenantId: TENANT_EVENT_IDS.T04, actual: 240000, leaderboard: 300000, multiplier: 1.25, items: [{ item_name: 'EVA Foam Sword', quantity: 1, unit_price_idr: 240000 }], createdAt: isoAtOffsetMinutes(92) }),

  makeSeedTx({ seq: 401, clientTxId: 'SEED-CF-401', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P04, tenantId: TENANT_EVENT_IDS.T02, actual: 350000, createdAt: isoAtOffsetMinutes(30) }),
  makeSeedTx({ seq: 402, clientTxId: 'SEED-CF-402', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P04, tenantId: TENANT_EVENT_IDS.T03, actual: 250000, createdAt: isoAtOffsetMinutes(50) }),
  makeSeedTx({ seq: 403, clientTxId: 'SEED-CF-403', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P04, tenantId: TENANT_EVENT_IDS.T06, actual: 200000, leaderboard: 300000, multiplier: 1.5, items: [{ item_name: 'Anisong LP Bundle', quantity: 1, unit_price_idr: 200000 }], createdAt: isoAtOffsetMinutes(72) }),

  makeSeedTx({ seq: 501, clientTxId: 'SEED-CF-501', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P05, tenantId: TENANT_EVENT_IDS.T01, actual: 280000, createdAt: isoAtOffsetMinutes(45) }),
  makeSeedTx({ seq: 502, clientTxId: 'SEED-CF-502', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P05, tenantId: TENANT_EVENT_IDS.T04, actual: 240000, createdAt: isoAtOffsetMinutes(68) }),
  makeSeedTx({ seq: 503, clientTxId: 'SEED-CF-503', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P05, tenantId: TENANT_EVENT_IDS.T05, actual: 200000, leaderboard: 250000, multiplier: 1.25, createdAt: isoAtOffsetMinutes(90) }),

  makeSeedTx({ seq: 601, clientTxId: 'SEED-CF-601', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P06, tenantId: TENANT_EVENT_IDS.T01, actual: 300000, createdAt: isoAtOffsetMinutes(60) }),
  makeSeedTx({ seq: 602, clientTxId: 'SEED-CF-602', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P06, tenantId: TENANT_EVENT_IDS.T02, actual: 180000, createdAt: isoAtOffsetMinutes(85) }),
  makeSeedTx({ seq: 603, clientTxId: 'SEED-CF-603', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P06, tenantId: TENANT_EVENT_IDS.T07, actual: 120000, leaderboard: 205000, multiplier: 1.5, hiddenBounty: true, hiddenBountyBonus: 25000, items: [{ item_name: 'Full Charm Set', quantity: 1, unit_price_idr: 120000 }], createdAt: isoAtOffsetMinutes(112) }),

  makeSeedTx({ seq: 701, clientTxId: 'SEED-CF-701', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P07, tenantId: TENANT_EVENT_IDS.T01, actual: 250000, createdAt: isoAtOffsetMinutes(70) }),
  makeSeedTx({ seq: 702, clientTxId: 'SEED-CF-702', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P07, tenantId: TENANT_EVENT_IDS.T03, actual: 300000, createdAt: isoAtOffsetMinutes(135) }),

  makeSeedTx({ seq: 801, clientTxId: 'SEED-CF-801', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P08, tenantId: TENANT_EVENT_IDS.T02, actual: 260000, createdAt: isoAtOffsetMinutes(78) }),
  makeSeedTx({ seq: 802, clientTxId: 'SEED-CF-802', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P08, tenantId: TENANT_EVENT_IDS.T04, actual: 210000, createdAt: isoAtOffsetMinutes(142) }),

  makeSeedTx({ seq: 901, clientTxId: 'SEED-CF-901', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P09, tenantId: TENANT_EVENT_IDS.T01, actual: 190000, createdAt: isoAtOffsetMinutes(80) }),
  makeSeedTx({ seq: 902, clientTxId: 'SEED-CF-902', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P09, tenantId: TENANT_EVENT_IDS.T05, actual: 220000, createdAt: isoAtOffsetMinutes(145) }),

  makeSeedTx({ seq: 1001, clientTxId: 'SEED-CF-1001', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P10, tenantId: TENANT_EVENT_IDS.T02, actual: 160000, createdAt: isoAtOffsetMinutes(95) }),
  makeSeedTx({ seq: 1002, clientTxId: 'SEED-CF-1002', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P10, tenantId: TENANT_EVENT_IDS.T03, actual: 170000, createdAt: isoAtOffsetMinutes(158) }),
  makeSeedTx({ seq: 1003, clientTxId: 'SEED-CF-1003-VOID', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P10, tenantId: TENANT_EVENT_IDS.T03, actual: 1700000, status: 'voided', voidedAt: isoAtOffsetMinutes(157), voidedByUserId: USER_IDS.ADMIN, createdAt: isoAtOffsetMinutes(156) }),

  makeSeedTx({ seq: 1101, clientTxId: 'SEED-CF-1101', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P11, tenantId: TENANT_EVENT_IDS.T01, actual: 240000, createdAt: isoAtOffsetMinutes(118) }),

  makeSeedTx({ seq: 1201, clientTxId: 'SEED-CF-1201', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P12, tenantId: TENANT_EVENT_IDS.T02, actual: 185000, createdAt: isoAtOffsetMinutes(120) }),
  makeSeedTx({ seq: 1202, clientTxId: 'SEED-CF-1202', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P12, tenantId: TENANT_EVENT_IDS.T04, actual: 15000, createdAt: isoAtOffsetMinutes(132) }),

  makeSeedTx({ seq: 1301, clientTxId: 'SEED-CF-1301', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P13, tenantId: TENANT_EVENT_IDS.T01, actual: 140000, createdAt: isoAtOffsetMinutes(140) }),

  makeSeedTx({ seq: 1401, clientTxId: 'SEED-CF-1401', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P14, tenantId: TENANT_EVENT_IDS.T03, actual: 65000, createdAt: isoAtOffsetMinutes(150) }),
  makeSeedTx({ seq: 1402, clientTxId: 'SEED-CF-1402', eventId: EVENT_IDS.ACTIVE_COMIFURO, participantId: PARTICIPANT_IDS.P14, tenantId: TENANT_EVENT_IDS.T04, actual: 45000, isFlagged: true, flagReason: 'RAPID_CROSS_BOOTH_SCAN (<20s)', items: [{ item_name: 'LED Star Hairpin', quantity: 1, unit_price_idr: 45000 }], createdAt: new Date(BASE_TIME_MS + 150 * 60_000 + 10_000).toISOString() }),
];

const BUYER_PROFILES: readonly SeedProfile[] = [
  { id: USER_IDS.BUYER_01, email: 'rizky.pratama@demo.id', username: 'RizkyPratama', badges: ['Speedrunner Streak', 'Bounty Hunter', 'Patron Whale'] },
  { id: USER_IDS.BUYER_02, email: 'sora.aoi@demo.id', username: 'SoraAoi', badges: ['Speedrunner Streak', 'Patron Whale'] },
  { id: USER_IDS.BUYER_03, email: 'kenji.watanabe@demo.id', username: 'KenjiWatanabe', badges: ['Speedrunner Streak', 'Patron Whale'] },
  { id: USER_IDS.BUYER_04, email: 'nadia.putri@demo.id', username: 'NadiaPutri', badges: ['Speedrunner Streak', 'Bounty Hunter'] },
  { id: USER_IDS.BUYER_05, email: 'bima.sakura@demo.id', username: 'BimaSakura', badges: ['Speedrunner Streak'] },
  { id: USER_IDS.BUYER_06, email: 'yuki.tanaka@demo.id', username: 'YukiTanaka', badges: ['Speedrunner Streak', 'Bounty Hunter'] },
  { id: USER_IDS.BUYER_07, email: 'daffa.alfarizi@demo.id', username: 'DaffaAlfarizi', badges: [] },
  { id: USER_IDS.BUYER_08, email: 'clarissa.v@demo.id', username: 'ClarissaV', badges: [] },
  { id: USER_IDS.BUYER_09, email: 'fajar.kurosaki@demo.id', username: 'FajarKurosaki', badges: [] },
  { id: USER_IDS.BUYER_10, email: 'hana.mizuki@demo.id', username: 'HanaMizuki', badges: [] },
  { id: USER_IDS.BUYER_11, email: 'gavin.lim@demo.id', username: 'GavinLim', badges: [] },
  { id: USER_IDS.BUYER_12, email: 'mikaela.s@demo.id', username: 'MikaelaS', badges: [] },
  { id: USER_IDS.BUYER_13, email: 'arif.nugroho@demo.id', username: 'ArifNugroho', badges: [] },
  { id: USER_IDS.BUYER_14, email: 'tania.chandra@demo.id', username: 'TaniaChandra', badges: [] },
  { id: USER_IDS.BUYER_15, email: 'zaki.hidayat@demo.id', username: 'ZakiHidayat', badges: [] },
];

const MERCHANT_PROFILES: readonly SeedProfile[] = [
  { id: USER_IDS.MERCHANT_01, email: 'kitsune@demo.id', username: 'KitsuneInk', badges: ['Top Booth Seller'] },
  { id: USER_IDS.MERCHANT_02, email: 'pixelneko@demo.id', username: 'PixelNeko', badges: ['Top Booth Seller'] },
  { id: USER_IDS.MERCHANT_03, email: 'mechaforge@demo.id', username: 'MechaForge', badges: [] },
  { id: USER_IDS.MERCHANT_04, email: 'starlight@demo.id', username: 'StarlightProps', badges: [] },
  { id: USER_IDS.MERCHANT_05, email: 'matchacafe@demo.id', username: 'MatchaManga', badges: [] },
  { id: USER_IDS.MERCHANT_06, email: 'shibuyavinyl@demo.id', username: 'ShibuyaVinyl', badges: [] },
  { id: USER_IDS.MERCHANT_07, email: 'chibicharm@demo.id', username: 'ChibiAtelier', badges: [] },
  { id: USER_IDS.MERCHANT_08, email: 'retroarcade@demo.id', username: 'RetroArcade', badges: [] },
];

const ADMIN_USER: UserRecord = {
  id: USER_IDS.ADMIN,
  email: 'organizer@comifuro-demo.id',
  username: 'ComifuroAdmin',
  password_hash: 'DEMO_HASH_ADMIN',
  active_view_mode: 'buyer',
  lifetime_actual_spent_idr: 0,
  lifetime_sales_idr: 0,
  events_count: 2,
  earned_badges: ['Event Organizer'],
  created_at: archivedIsoAtMinutes(-2880),
  updated_at: isoAtOffsetMinutes(0),
};

const ticketId = (index: number): string => makePrefixedUuid('80000000', index);
const TICKET_CREATED_AT = isoAtOffsetMinutes(-1440);

const SEED_TICKET_UIDS: TicketUid[] = [
  { id: ticketId(1), event_id: EVENT_IDS.ACTIVE_COMIFURO, uid_code: 'TKT-DEMO-BYR', role_type: 'buyer', claimed_by_user_id: null, claimed_at: null, created_at: TICKET_CREATED_AT },
  { id: ticketId(2), event_id: EVENT_IDS.ACTIVE_COMIFURO, uid_code: 'TKT-DEMO-SLR', role_type: 'merchant', claimed_by_user_id: null, claimed_at: null, created_at: TICKET_CREATED_AT },
  ...MERCHANT_PROFILES.map((m, idx): TicketUid => ({
    id: ticketId(100 + idx),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    uid_code: `TKT-CF20-SLR-${String(idx + 1).padStart(2, '0')}`,
    role_type: 'merchant',
    claimed_by_user_id: m.id,
    claimed_at: isoAtOffsetMinutes(-60),
    created_at: TICKET_CREATED_AT,
  })),
  ...BUYER_PROFILES.map((b, idx): TicketUid => ({
    id: ticketId(200 + idx),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    uid_code: `TKT-CF20-BYR-${String(idx + 1).padStart(2, '0')}`,
    role_type: 'buyer',
    claimed_by_user_id: b.id,
    claimed_at: isoAtOffsetMinutes(idx + 1),
    created_at: TICKET_CREATED_AT,
  })),
];

const chatId = (index: number): string => makePrefixedUuid('90000000', index);

const SEED_CHAT_MESSAGES: EventChatMessage[] = [
  {
    id: chatId(1),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.ADMIN,
    sender_username: 'ComifuroAdmin',
    sender_role: 'organizer',
    message_type: 'admin_announcement',
    announcement_text:
      'Welcome to Comifuro Demo! Collect a stamp at every booth. The leaderboard ranks everybody by the Rupiah they spent.',
    target_character: null,
    target_location: null,
    target_activity: null,
    interested_user_ids: [USER_IDS.BUYER_01, USER_IDS.BUYER_02, USER_IDS.BUYER_04],
    is_pinned: true,
    created_at: isoAtOffsetMinutes(2),
  },
  {
    id: chatId(2),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.ADMIN,
    sender_username: 'ComifuroAdmin',
    sender_role: 'organizer',
    message_type: 'admin_announcement',
    announcement_text:
      'GOLD COLD-BOOTH BOUNTY LIVE (30m): Booth C-09 Shibuya Vinyl & Pins and Booth D-02 Chibi Charm Atelier are in the spotlight. Stop by!',
    target_character: null,
    target_location: null,
    target_activity: null,
    interested_user_ids: [USER_IDS.BUYER_01, USER_IDS.BUYER_06],
    is_pinned: true,
    created_at: isoAtOffsetMinutes(70),
  },
  {
    id: chatId(3),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.BUYER_02,
    sender_username: 'SoraAoi',
    sender_role: 'buyer',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Ahri (Spirit Blossom)',
    target_location: 'Photo Zone A',
    target_activity: 'Photoshoot',
    interested_user_ids: [USER_IDS.BUYER_04, USER_IDS.BUYER_08],
    is_pinned: false,
    created_at: isoAtOffsetMinutes(45),
  },
  {
    id: chatId(4),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.BUYER_03,
    sender_username: 'KenjiWatanabe',
    sender_role: 'buyer',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Leon S. Kennedy',
    target_location: 'Booth B-12 (Starlight Cosplay Props)',
    target_activity: 'Reels / TikTok Collab',
    interested_user_ids: [USER_IDS.BUYER_01, USER_IDS.MERCHANT_04],
    is_pinned: false,
    created_at: isoAtOffsetMinutes(66),
  },
  {
    id: chatId(5),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.MERCHANT_01,
    sender_username: 'KitsuneInk',
    sender_role: 'merchant',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Naruto / Sasuke Duo',
    target_location: 'Booth A-01 (Kitsune Ink Studio)',
    target_activity: 'Group Meetup',
    interested_user_ids: [USER_IDS.BUYER_05, USER_IDS.BUYER_09, USER_IDS.BUYER_11],
    is_pinned: false,
    created_at: isoAtOffsetMinutes(98),
  },
  {
    id: chatId(6),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.BUYER_06,
    sender_username: 'YukiTanaka',
    sender_role: 'buyer',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Luffy Gear 5',
    target_location: 'Main Stage',
    target_activity: 'Merch Trade',
    interested_user_ids: [USER_IDS.BUYER_07],
    is_pinned: false,
    created_at: isoAtOffsetMinutes(125),
  },
  {
    id: chatId(7),
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    sender_user_id: USER_IDS.MERCHANT_06,
    sender_username: 'ShibuyaVinyl',
    sender_role: 'merchant',
    message_type: 'looking_for',
    announcement_text: null,
    target_character: 'Bocchi / Kessoku Band',
    target_location: 'Booth C-09 (Shibuya Vinyl & Pins)',
    target_activity: 'Hangout',
    interested_user_ids: [USER_IDS.BUYER_04, USER_IDS.BUYER_12],
    is_pinned: false,
    created_at: isoAtOffsetMinutes(148),
  },
];

/** Fanmeet pages: KitsuneInk has a goal, Pixel Neko also its own tier names. */
const FANMEET_BY_BRAND = new Map<string, SeedFanmeet>([
  [
    BRAND_IDS.KITSUNE,
    {
      supporter_board_visibility: 'top10',
      fanmeet_goal_target_idr: 3_000_000,
      fanmeet_goal_label: 'Special Group Pose Session',
    },
  ],
  [
    BRAND_IDS.PIXEL_NEKO,
    {
      supporter_board_visibility: 'top20',
      fanmeet_goal_target_idr: 2_000_000,
      fanmeet_goal_label: 'Cat-Ear Photo Session',
      supporter_tiers: [
        { name: 'Neko Friend', min_spend_idr: 50_000 },
        { name: 'Neko Squad', min_spend_idr: 150_000 },
        { name: 'Neko Royalty', min_spend_idr: 300_000 },
      ],
    },
  ],
  [BRAND_IDS.STARLIGHT, { supporter_board_visibility: 'top3' }],
]);

const SEED_SUPPORTER_PERKS: BoothSupporterPerk[] = [
  {
    id: makePrefixedUuid('80000000', 1),
    tenant_id: BRAND_IDS.KITSUNE,
    event_id: EVENT_IDS.ACTIVE_COMIFURO,
    buyer_user_id: USER_IDS.BUYER_06,
    perk_claimed: true,
    perk_note: 'Signed cheki',
    claimed_at: isoAtOffsetMinutes(150),
  },
  {
    id: makePrefixedUuid('80000000', 2),
    tenant_id: BRAND_IDS.KITSUNE,
    event_id: null,
    buyer_user_id: USER_IDS.BUYER_01,
    perk_claimed: true,
    perk_note: 'Shoutout + free sticker',
    claimed_at: isoAtOffsetMinutes(150),
  },
];

/** Starlight also registered at the archived event but sold nothing there (Floor Traffic Radar sample). */
function withQuietBooth<T extends Pick<DemoSeedDataset, 'tenant_events' | 'users'>>(ds: T): T {
  const model = ds.tenant_events.find((te) => te.id === TENANT_EVENT_IDS.T04);
  if (!model) return ds;
  const quiet = {
    ...model,
    id: '30000000-0000-4000-8000-000000000003',
    event_id: EVENT_IDS.ARCHIVED_CSF,
    booth_number: 'AA-12',
    event_sales_idr: 0,
    total_buyers: 0,
    unique_stamps_count: 0,
    created_at: archivedIsoAtMinutes(-60),
  };
  return {
    ...ds,
    tenant_events: [...ds.tenant_events, quiet],
    users: ds.users.map((u) => (u.id === USER_IDS.MERCHANT_04 ? { ...u, events_count: u.events_count + 1 } : u)),
  };
}

const BASE_SEED_DATA = buildDemoSeedDataset({
  events: SEED_EVENTS,
  participantBlueprints: PARTICIPANT_BLUEPRINTS,
  tenantBlueprints: TENANT_BLUEPRINTS,
  brandIdByOwner: BRAND_ID_BY_OWNER,
  qrisByBrand: QRIS_PAYLOAD_BY_BRAND,
  fanmeetByBrand: FANMEET_BY_BRAND,
  supporterPerks: SEED_SUPPORTER_PERKS,
  organizerBrand: ORGANIZER_BRAND,
  itemBlueprints: SEED_ITEM_BLUEPRINTS,
  txBlueprints: SEED_TX_BLUEPRINTS,
  adminUser: ADMIN_USER,
  merchantProfiles: MERCHANT_PROFILES,
  buyerProfiles: BUYER_PROFILES,
  merchantCreatedAt: archivedIsoAtMinutes(-2000),
  buyerCreatedAt: archivedIsoAtMinutes(-1500),
  profileUpdatedAt: isoAtOffsetMinutes(10),
  rolesGrantedAt: archivedIsoAtMinutes(-2880),
  ticketUids: SEED_TICKET_UIDS,
  chatMessages: SEED_CHAT_MESSAGES,
});

/** The seed plus the sample photo packs and a booth without sales, which only Demo Mode has. */
export const DEMO_SEED_DATA: DemoSeedDataset = withDemoPhotoPacks(withQuietBooth(BASE_SEED_DATA));

export function verifySeedIntegrity(dataset: DemoSeedDataset = DEMO_SEED_DATA): {
  valid: boolean;
  issues: string[];
} {
  return verifySeedDatasetIntegrity(dataset);
}