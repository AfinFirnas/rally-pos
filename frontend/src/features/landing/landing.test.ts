// Phase 16: public landing homepage — routes, /auth?mode=register pre-selection,
// public events (no private leakage), Dark/Light toggle wiring and Sky Hours CSS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { SHOW_DEMO_PREVIEW } from '../identity/demoPreview';
import {
  AUTH_PATH,
  AUTH_REGISTER_PATH,
  EVENT_HUB_PATH,
  LANDING_PATH,
  LANDING_SECTIONS,
  authModeFromSearch,
  landingNavCta,
  publicEventDestination,
} from './landingRoutes';
import {
  eventGridClass,
  localPublicEvents,
  publicEventPhase,
  publicTicketingLabel,
  sortPublicEvents,
  toPublicEvent,
  type PublicEvent,
} from './publicEvents';
import { safeRedirectPath } from '../sales/walkUp';
import { DEMO_SEED_DATA } from '../../db/seed';
import { THEMES, THEME_STORAGE_KEY, getStoredTheme, setTheme } from '../../lib/theme';
import type { Event } from '../../types/types';

const SRC = path.join(process.cwd(), 'src');
const read = (rel: string) => readFileSync(path.join(SRC, rel), 'utf8');

const PUBLIC_KEYS = [
  'banner_url',
  'booth_count',
  'date',
  'description',
  'end_date',
  'id',
  'location',
  'name',
  'status',
  'ticketing_label',
  'time',
].sort();

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

test('/auth?mode=register pre-selects Create Account; anything else is Sign In', () => {
  assert.equal(authModeFromSearch('?mode=register'), 'register');
  assert.equal(authModeFromSearch('mode=REGISTER'), 'register');
  assert.equal(authModeFromSearch(new URLSearchParams({ mode: 'register', redirect: '/events' })), 'register');
  assert.equal(authModeFromSearch(''), 'login');
  assert.equal(authModeFromSearch('?mode=login'), 'login');
  assert.equal(authModeFromSearch('?mode=admin'), 'login');
  // The landing CTAs' own target resolves to the register tab.
  assert.equal(authModeFromSearch(AUTH_REGISTER_PATH.split('?')[1]), 'register');
  assert.ok(AUTH_REGISTER_PATH.startsWith(`${AUTH_PATH}?`));
});

test('navbar CTA: auth destination for visitors, Open Event Hub when signed in', () => {
  assert.deepEqual(landingNavCta(false), { label: 'LOGIN / REGISTER', shortLabel: 'Login', to: AUTH_PATH });
  assert.deepEqual(landingNavCta(true), { label: 'Open Event Hub', shortLabel: 'Event Hub', to: EVENT_HUB_PATH });
});

test('signed-out navbar splits into a Sign in link and a Sign up button', () => {
  const nav = read('features/landing/components/LandingNavbar.tsx');
  assert.match(nav, /to=\{AUTH_PATH\}\s+className="landing-nav-link hidden [^"]*sm:inline-flex"\s*>\s*Sign in\s*</);
  assert.match(nav, /to=\{AUTH_REGISTER_PATH\}\s+className="group [^"]*bg-brand [^"]*"\s*>\s*Sign up\s*<ArrowRight/);
});

test('event cards open the Event Hub when signed in, else /auth and back to the event', () => {
  assert.equal(publicEventDestination('evt-1', true), '/event/evt-1');
  const out = publicEventDestination('evt-1', false);
  assert.ok(out.startsWith('/auth?redirect='));
  const redirect = new URLSearchParams(out.split('?')[1]).get('redirect');
  assert.equal(safeRedirectPath(redirect), '/event/evt-1');
});

test('navbar anchors match the three landing sections', () => {
  assert.deepEqual(
    LANDING_SECTIONS.map((s) => [s.id, s.label]),
    [
      ['how-it-works', 'How It Works'],
      ['for-booths', 'For Booths'],
      ['live-events', 'Live Events'],
    ]
  );
  const page = read('features/landing/pages/LandingPage.tsx');
  for (const s of LANDING_SECTIONS) assert.match(page, new RegExp(`id="${s.id}"`));
  // Hero CTA: "Get Started →" opens the Create Account tab.
  assert.match(page, /to=\{AUTH_REGISTER_PATH\} className="landing-cta[^"]*">\s*Get Started\s*<ArrowRight/);
  assert.doesNotMatch(page, /Claim Your Passport/);
});

test('App routes / to the landing page and keeps /auth + KYUUCON completion', () => {
  const app = read('App.tsx');
  assert.equal(LANDING_PATH, '/');
  assert.match(app, /<Route path=\{LANDING_PATH\} element=\{<LandingPage \/>\} \/>/);
  assert.match(app, /<Route path="\/auth" element=\{<AuthPage \/>\} \/>/);
  assert.match(app, /<Route path="\/auth\/kyuucon\/complete" element=\{<KyuuconCompletePage \/>\} \/>/);
  const auth = read('features/identity/pages/AuthPage.tsx');
  assert.match(auth, /authModeFromSearch\(searchParams\)/);
  assert.match(auth, /Back to Home/);
  assert.match(auth, /AlternativeSignIns/, 'Continue with KYUUCON stays on /auth');
  assert.match(auth, /useDisplayNameAvailability/, 'Phase 14 display-name check stays on /auth');
});

// ---------------------------------------------------------------------------
// Public events (Demo Mode fallback mirrors GET /api/events/public)
// ---------------------------------------------------------------------------

test('demo public events: active only, whitelisted fields, no PINs / menus / codes', () => {
  const { events } = localPublicEvents(DEMO_SEED_DATA);
  const active = DEMO_SEED_DATA.events.filter((e) => e.status === 'active');
  assert.ok(active.length > 0, 'seed has an active event');
  assert.deepEqual(events.map((e) => e.id).sort(), active.map((e) => e.id).sort());

  const json = JSON.stringify(events);
  for (const ev of events) {
    assert.deepEqual(Object.keys(ev).sort(), PUBLIC_KEYS);
    assert.equal(ev.status, 'active');
    const boothCount = DEMO_SEED_DATA.tenant_events.filter((te) => te.event_id === ev.id).length;
    assert.equal(ev.booth_count, boothCount);
  }
  for (const e of DEMO_SEED_DATA.events) assert.ok(!json.includes(`"${e.admin_void_pin}"`), 'Void PIN leaked');
  for (const item of DEMO_SEED_DATA.tenant_items) assert.ok(!json.includes(item.item_name), 'menu item leaked');
  for (const t of DEMO_SEED_DATA.ticket_uids) assert.ok(!json.includes(t.uid_code), 'ticket code leaked');
  assert.ok(!/admin_void_pin|tenant_items|qr_code|price/.test(json));
});

test('toPublicEvent copies a whitelist even when the event carries private fields', () => {
  const base = DEMO_SEED_DATA.events[0];
  const ev = toPublicEvent({ ...base, admin_void_pin: '987654', status: 'active' } as Event, 3);
  assert.deepEqual(Object.keys(ev).sort(), PUBLIC_KEYS);
  assert.ok(!JSON.stringify(ev).includes('987654'));
});

test('ticketing label: KYUUCON / Custom advertised, disabled and mock hidden', () => {
  assert.equal(publicTicketingLabel({ ticketing_provider_type: 'kyuucon_2026', ticketing_enabled: true }), 'KYUUCON 2026 Ticket Supported');
  assert.equal(publicTicketingLabel({ ticketing_provider_type: 'custom_rest', ticketing_enabled: true }), 'Custom REST API Ticket Supported');
  assert.equal(publicTicketingLabel({ ticketing_provider_type: 'kyuucon_2026', ticketing_enabled: false }), null);
  assert.equal(publicTicketingLabel({ ticketing_provider_type: 'mock', ticketing_enabled: true }), null);
  assert.equal(publicTicketingLabel({ ticketing_provider_type: null }), null);
});

test('events sort soonest first and split into live / upcoming / still open', () => {
  const mk = (id: string, date: string | null): PublicEvent => ({
    id,
    name: id,
    description: '',
    date,
    end_date: null,
    time: null,
    location: null,
    status: 'active',
    booth_count: 0,
    ticketing_label: null,
  });
  assert.deepEqual(
    sortPublicEvents([mk('c', null), mk('b', '2027-01-10'), mk('a', '2026-12-19')]).map((e) => e.id),
    ['a', 'b', 'c']
  );
  const today = new Date(2026, 11, 17);
  assert.equal(publicEventPhase(mk('x', '2026-12-19'), today), 'upcoming');
  assert.equal(publicEventPhase(mk('x', '2026-12-17'), today), 'live');
  assert.equal(publicEventPhase({ date: '2026-12-03', end_date: '2026-12-24' }, today), 'live');
  assert.equal(publicEventPhase({ date: '2026-12-05', end_date: '2026-12-06' }, today), 'open');
  assert.equal(publicEventPhase(mk('x', '2026-12-05'), today), 'open');
  assert.equal(publicEventPhase(mk('x', null), today), 'live');
});

// ---------------------------------------------------------------------------
// Theme toggle
// ---------------------------------------------------------------------------

test('the four Sky Hours themes persist; Settings keeps the full picker', () => {
  assert.deepEqual(
    THEMES.map((t) => t.label),
    ['Astronomical Dawn', 'Midnight', 'Sunset Fire', 'Morning Haze']
  );
  const data = new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  for (const t of THEMES) {
    setTheme(t.id, { storage, root: null });
    assert.equal(data.get(THEME_STORAGE_KEY), t.id);
    assert.equal(getStoredTheme(storage), t.id);
  }
  const settings = read('features/identity/components/SettingsModal.tsx');
  assert.match(settings, /useTheme\(\)/, 'Settings uses the shared app-wide theme hook');
  assert.match(settings, /THEMES\.map/);
  assert.match(settings, /setTheme\(t\.id\)/);
});

test('landing navbar offers a Dark/Light toggle, not the four-theme dropdown', () => {
  const nav = read('features/landing/components/LandingNavbar.tsx');
  assert.match(nav, /<ThemeToggle \/>/);
  assert.doesNotMatch(nav, /ThemePicker/);
  const toggle = read('features/landing/components/ThemeToggle.tsx');
  assert.match(toggle, /useDarkLightTheme\(\)/);
  assert.equal(toggle.match(/<button/g)?.length, 1, 'one control for the whole pill');
  assert.ok(toggle.indexOf('<Sun') < toggle.indexOf('<Moon'), 'Sun left, Moon right');
  assert.match(toggle, /isDark \? 'translate-x-full' : ''/);
  assert.match(toggle, /motion-reduce:transition-none/);
  assert.match(toggle, /aria-label=\{label\}/);
  assert.match(toggle, /title=\{label\}/);
  assert.match(toggle, /role="switch"/);
  assert.match(toggle, /aria-checked=\{isDark\}/);
  assert.match(toggle, /Switch to light theme/);
  assert.match(toggle, /Switch to dark theme/);
  assert.doesNotMatch(toggle, /listbox|THEMES/);
});

// ---------------------------------------------------------------------------
// Sky Hours wiring & contrast of the landing styles
// ---------------------------------------------------------------------------

const css = read('index.css');
const landingCss = css.slice(css.indexOf('Phase 16: public landing homepage'));

test('landing CSS uses Sky Hours tokens only (no hardcoded dark-only colors)', () => {
  assert.ok(landingCss.length > 200, 'landing block found');
  const hexes = landingCss.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
  assert.deepEqual(hexes, ['#fff'], 'only the CTA label is a fixed color');
  for (const cls of ['.landing-accent-text', '.landing-eyebrow', '.landing-glow', '.landing-stars', '.landing-phone']) {
    assert.ok(landingCss.includes(`[data-theme='morning'] ${cls}`), `Morning Haze override for ${cls}`);
  }
  assert.match(landingCss, /prefers-reduced-motion: reduce[\s\S]*\.landing-float[\s\S]*animation: none/);
});

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const lum = ([r, g, bl]: [number, number, number]) => {
    const lin = (c: number) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(bl);
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('CTA white label clears WCAG AA on both gradient stops in every sky', () => {
  // flame-700 = orange-700, danger-700 = red-700 in every theme (Morning Haze keeps 700).
  const white: [number, number, number] = [255, 255, 255];
  for (const stop of [
    [194, 65, 12],
    [185, 28, 28],
  ] as [number, number, number][]) {
    assert.ok(contrast(white, stop) >= 4.5, `white on rgb(${stop}) = ${contrast(white, stop).toFixed(2)}`);
  }
});

test('demo role buttons never truncate and stack below 380px', () => {
  const picker = read('features/identity/components/DemoPresetPicker.tsx');
  assert.match(picker, /grid-cols-1[^"]*min-\[380px\]:grid-cols-2/);
  assert.doesNotMatch(picker, /\btruncate\b/);
});

// ---------------------------------------------------------------------------
// Polish pass: navbar stability, /auth focus, scroll, grid, PWA icons
// ---------------------------------------------------------------------------

test('the signed-out app header (/auth) offers the same toggle', () => {
  const shell = read('components/layout/AppShell.tsx');
  assert.match(shell, /\{!currentUser && <ThemeToggle \/>\}/);
});

test('navbar is a centered 3-column grid and the theme toggle has a fixed size', () => {
  const nav = read('features/landing/components/LandingNavbar.tsx');
  assert.match(nav, /md:grid-cols-\[1fr_auto_1fr\]/);
  assert.match(nav, /justify-self-start/);
  assert.match(nav, /justify-self-end/);
  const toggle = read('features/landing/components/ThemeToggle.tsx');
  assert.match(toggle, /h-8 shrink-0/);
});

test('Morning Haze darkens the landing nav links and controls', () => {
  assert.match(css, /\[data-theme='morning'\] \.landing-nav-link \{\s*color: rgb\(var\(--tm-ink-soft\)\)/);
  assert.match(css, /\[data-theme='morning'\] \.landing-nav-control \{\s*color: rgb\(var\(--tm-ink\)\)/);
});

test('/auth is the focused card only: no duplicate marketing hero', () => {
  const auth = read('features/identity/pages/AuthPage.tsx');
  for (const gone of ['Every Booth Visited', 'Visitor Pass Ready', 'Optional Tenant Switch']) {
    assert.ok(!auth.includes(gone), `${gone} removed from /auth`);
  }
  assert.match(auth, /max-w-md/);
  assert.match(auth, /Try Interactive Demo/);
  assert.doesNotMatch(auth, /Continue with Google/);
});

test('Interactive Demo Preview is hidden on the landing page and /auth', () => {
  assert.equal(SHOW_DEMO_PREVIEW, false);
  assert.match(read('features/landing/pages/LandingPage.tsx'), /\{SHOW_DEMO_PREVIEW && !currentUser && \(/);
  assert.match(read('features/identity/pages/AuthPage.tsx'), /\{SHOW_DEMO_PREVIEW && \(/);
});

test('route changes scroll to top (except #hash links)', () => {
  const app = read('App.tsx');
  assert.match(read('components/layout/RouteGuards.tsx'), /if \(!hash\) window\.scrollTo\(0, 0\)/);
  assert.match(app, /<ScrollToTop \/>/);
});

test('landing sections share scroll-mt-20 below the sticky navbar', () => {
  const page = read('features/landing/pages/LandingPage.tsx');
  for (const s of LANDING_SECTIONS) {
    assert.match(page, new RegExp(`id="${s.id}" className="scroll-mt-20 `));
  }
});

test('live events grid never leaves empty columns', () => {
  assert.equal(eventGridClass(0), 'mx-auto w-full max-w-xl grid-cols-1');
  assert.equal(eventGridClass(1), 'mx-auto w-full max-w-xl grid-cols-1');
  assert.equal(eventGridClass(2), 'md:grid-cols-2');
  assert.ok(!eventGridClass(2).includes('grid-cols-3'));
  assert.equal(eventGridClass(3), 'sm:grid-cols-2 lg:grid-cols-3');
  assert.equal(eventGridClass(7), 'sm:grid-cols-2 lg:grid-cols-3');
});

test('mobile mini stamps are 32x32 theme-adaptive badges', () => {
  const show = read('features/landing/components/PassportShowcase.tsx');
  assert.match(show, /landing-mini-stamp flex h-8 w-8/);
  assert.match(css, /\.landing-mini-stamp \{/);
});

test('every manifest / index.html icon is a real PNG of the declared size', () => {
  const root = path.join(process.cwd());
  const manifest = JSON.parse(readFileSync(path.join(root, 'public', 'manifest.json'), 'utf8')) as {
    icons: { src: string; sizes: string; type: string }[];
  };
  const html = readFileSync(path.join(root, 'index.html'), 'utf8');
  const htmlIcons = [...html.matchAll(/href="(\/icons\/[^"]+\.png)"/g)].map((m) => m[1]);
  assert.ok(manifest.icons.length >= 2 && htmlIcons.length >= 1);
  const declared = new Map(manifest.icons.map((i) => [i.src, i.sizes]));
  for (const src of new Set([...declared.keys(), ...htmlIcons])) {
    const buf = readFileSync(path.join(root, 'public', src));
    assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', `${src} is a PNG`);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    const size = declared.get(src);
    if (size) assert.equal(`${w}x${h}`, size, `${src} matches its manifest size`);
  }
  assert.match(html, /<meta name="mobile-web-app-capable" content="yes" \/>/);
});
