/**
 * Sky Hours theme engine. Four skies, each a 4-stop vertical gradient canvas
 * with solid functional surfaces on top (tokens live in src/index.css).
 *
 * The active theme is stored on <html data-theme="..."> and persisted in
 * localStorage under THEME_STORAGE_KEY. index.html carries an inline copy of
 * the read logic so the right sky paints before React mounts (zero flash);
 * keep the key, ids and default in sync with that script.
 */

export type ThemeId = 'dawn' | 'midnight' | 'sunset' | 'morning';

export interface ThemeMeta {
  id: ThemeId;
  label: string;
  /** Sky time the palette is sampled from (HH:MM). */
  /** Top-to-bottom gradient stops, used for picker swatches. */
  stops: readonly [string, string, string, string];
  /** Page canvas color, mirrored to <meta name="theme-color">. */
  canvas: string;
  colorScheme: 'dark' | 'light';
  isDefault?: boolean;
}

export const THEME_STORAGE_KEY = 'rallypos_theme';
export const DEFAULT_THEME: ThemeId = 'dawn';
/** The dark sky to return to when toggling back from a light one. */
export const LAST_DARK_THEME_KEY = 'rallypos_last_dark_theme';
/** Fired on window after a theme is applied; detail is the ThemeId. */
export const THEME_CHANGE_EVENT = 'rallypos:themechange';

export const THEMES: readonly ThemeMeta[] = [
  {
    id: 'dawn',
    label: 'Astronomical Dawn',
    stops: ['#0B1026', '#1B2350', '#3A3F7A', '#6E5A93'],
    canvas: '#0B1026',
    colorScheme: 'dark',
    isDefault: true,
  },
  {
    id: 'midnight',
    label: 'Midnight',
    stops: ['#04060F', '#0A1024', '#14213F', '#22355E'],
    canvas: '#04060F',
    colorScheme: 'dark',
  },
  {
    id: 'sunset',
    label: 'Sunset Fire',
    stops: ['#2B1B4A', '#8A2F5E', '#E8554A', '#FFB45E'],
    canvas: '#160E26',
    colorScheme: 'dark',
  },
  {
    id: 'morning',
    label: 'Morning Haze',
    stops: ['#8FB8E0', '#BFD6EC', '#E8EEF3', '#F7EFE2'],
    canvas: '#F7EFE2',
    colorScheme: 'light',
  },
] as const;

const THEME_IDS = new Set<string>(THEMES.map((t) => t.id));

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && THEME_IDS.has(value);
}

export function getThemeMeta(id: ThemeId): ThemeMeta {
  return THEMES.find((t) => t.id === id) ?? THEMES[0];
}

/** CSS gradient for a theme's swatch (same stops as its --sky-gradient). */
export function skyGradientCss(id: ThemeId): string {
  const [a, b, c, d] = getThemeMeta(id).stops;
  return `linear-gradient(180deg, ${a} 0%, ${b} 33%, ${c} 67%, ${d} 100%)`;
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // Access can throw (Safari private mode, sandboxed iframes).
    return null;
  }
}

/** Persisted theme, falling back to dawn when missing, invalid or unreadable. */
export function getStoredTheme(storage: StorageLike | null = defaultStorage()): ThemeId {
  if (!storage) return DEFAULT_THEME;
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isThemeId(raw) ? raw : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** Theme currently painted on <html>, or dawn if none / unknown. */
export function getActiveTheme(root: HTMLElement | null = defaultRoot()): ThemeId {
  const current = root?.dataset.theme;
  return isThemeId(current) ? current : DEFAULT_THEME;
}

function defaultRoot(): HTMLElement | null {
  return typeof document === 'undefined' ? null : document.documentElement;
}

/**
 * Swap every color in one frame: without this, elements with `transition`
 * fade to the new sky while the rest snap, which reads as a glitch.
 */
function suppressTransitions(root: HTMLElement): void {
  const win = root.ownerDocument?.defaultView;
  if (!win || typeof win.requestAnimationFrame !== 'function') return;
  root.setAttribute('data-theme-switching', '');
  win.requestAnimationFrame(() => {
    win.requestAnimationFrame(() => root.removeAttribute('data-theme-switching'));
  });
}

/** Paint a theme on <html> (data-theme, color-scheme, meta theme-color). */
export function applyTheme(id: ThemeId, root: HTMLElement | null = defaultRoot()): ThemeId {
  const theme = isThemeId(id) ? id : DEFAULT_THEME;
  if (!root) return theme;
  const meta = getThemeMeta(theme);
  suppressTransitions(root);
  root.dataset.theme = theme;
  root.style.colorScheme = meta.colorScheme;
  const doc = root.ownerDocument;
  doc?.querySelector('meta[name="theme-color"]')?.setAttribute('content', meta.canvas);
  const win = doc?.defaultView;
  if (win && typeof win.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    win.dispatchEvent(new CustomEvent<ThemeId>(THEME_CHANGE_EVENT, { detail: theme }));
  }
  return theme;
}

/** Apply a theme and persist it. Persisting is best-effort. */
export function setTheme(
  id: ThemeId,
  options: { storage?: StorageLike | null; root?: HTMLElement | null } = {}
): ThemeId {
  const theme = applyTheme(id, options.root === undefined ? defaultRoot() : options.root);
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  try {
    storage?.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Quota / privacy mode: the theme still applies for this session.
  }
  rememberDarkTheme(theme, storage);
  return theme;
}

function rememberDarkTheme(theme: ThemeId, storage: StorageLike | null): void {
  if (getThemeMeta(theme).colorScheme !== 'dark') return;
  try {
    storage?.setItem(LAST_DARK_THEME_KEY, theme);
  } catch {
    // Best-effort, like the theme itself.
  }
}

function getLastDarkTheme(storage: StorageLike | null): ThemeId {
  try {
    const raw = storage?.getItem(LAST_DARK_THEME_KEY);
    return isThemeId(raw) && getThemeMeta(raw).colorScheme === 'dark' ? raw : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** Public-page switch: any dark sky <-> Morning Haze, returning to the last dark sky used. */
export function toggleDarkLightTheme(
  options: { storage?: StorageLike | null; root?: HTMLElement | null } = {}
): ThemeId {
  const root = options.root === undefined ? defaultRoot() : options.root;
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const active = getActiveTheme(root);
  if (getThemeMeta(active).colorScheme === 'light') {
    return setTheme(getLastDarkTheme(storage), { storage, root });
  }
  // The active sky may have been painted on load without going through setTheme().
  rememberDarkTheme(active, storage);
  return setTheme('morning', { storage, root });
}

/** Re-apply the stored theme (the inline script in index.html normally did this already). */
export function initTheme(
  options: { storage?: StorageLike | null; root?: HTMLElement | null } = {}
): ThemeId {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  return applyTheme(getStoredTheme(storage), options.root === undefined ? defaultRoot() : options.root);
}
