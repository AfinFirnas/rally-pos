import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_THEME,
  LAST_DARK_THEME_KEY,
  THEMES,
  THEME_STORAGE_KEY,
  applyTheme,
  getActiveTheme,
  getStoredTheme,
  initTheme,
  isThemeId,
  setTheme,
  skyGradientCss,
  toggleDarkLightTheme,
} from './theme';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

function throwingStorage() {
  return {
    getItem: (): string | null => {
      throw new Error('SecurityError');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
}

/** Minimal stand-in for <html> + its document (no DOM in node:test). */
function fakeRoot() {
  const meta = {
    content: '#4f46e5',
    setAttribute(name: string, value: string) {
      if (name === 'content') this.content = value;
    },
  };
  const root = {
    dataset: {} as Record<string, string>,
    style: { colorScheme: '' },
    attrs: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
      if (name === 'data-theme') this.dataset.theme = value;
    },
    ownerDocument: {
      querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
      defaultView: null,
    },
  };
  return { root, meta, el: root as unknown as HTMLElement };
}

test('theme: exactly four skies, dawn is the single default', () => {
  assert.deepEqual(
    THEMES.map((t) => t.id),
    ['dawn', 'midnight', 'sunset', 'morning']
  );
  assert.equal(DEFAULT_THEME, 'dawn');
  assert.deepEqual(
    THEMES.filter((t) => t.isDefault).map((t) => t.id),
    ['dawn']
  );
  assert.equal(THEME_STORAGE_KEY, 'rallypos_theme');
  for (const t of THEMES) assert.equal(t.stops.length, 4);
  assert.equal(THEMES.find((t) => t.id === 'morning')?.colorScheme, 'light');
});

test('theme: isThemeId only accepts the four ids', () => {
  for (const id of ['dawn', 'midnight', 'sunset', 'morning']) assert.ok(isThemeId(id));
  for (const bad of ['', 'Dawn', 'dark', 'light', 'tokyo', null, undefined, 3, {}]) {
    assert.equal(isThemeId(bad), false);
  }
});

test('theme: stored value falls back to dawn when missing, invalid or unreadable', () => {
  assert.equal(getStoredTheme(memoryStorage()), 'dawn');
  assert.equal(getStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: 'sunset' })), 'sunset');
  assert.equal(getStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: 'morning' })), 'morning');
  assert.equal(getStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: 'neon' })), 'dawn');
  assert.equal(getStoredTheme(memoryStorage({ [THEME_STORAGE_KEY]: ' midnight' })), 'dawn');
  assert.equal(getStoredTheme(throwingStorage()), 'dawn');
  assert.equal(getStoredTheme(null), 'dawn');
});

test('theme: applyTheme sets data-theme, color-scheme and meta theme-color', () => {
  const { root, meta, el } = fakeRoot();
  assert.equal(applyTheme('morning', el), 'morning');
  assert.equal(root.dataset.theme, 'morning');
  assert.equal(root.style.colorScheme, 'light');
  assert.equal(meta.content, '#F7EFE2');
  assert.equal(getActiveTheme(el), 'morning');

  applyTheme('sunset', el);
  assert.equal(root.dataset.theme, 'sunset');
  assert.equal(root.style.colorScheme, 'dark');
  assert.equal(meta.content, '#160E26');

  // A bad id from untyped callers never leaves the page unthemed.
  applyTheme('neon' as never, el);
  assert.equal(root.dataset.theme, 'dawn');
});

test('theme: getActiveTheme reads <html>, defaulting to dawn', () => {
  const { root, el } = fakeRoot();
  assert.equal(getActiveTheme(el), 'dawn');
  root.dataset.theme = 'midnight';
  assert.equal(getActiveTheme(el), 'midnight');
  root.dataset.theme = 'bogus';
  assert.equal(getActiveTheme(el), 'dawn');
  assert.equal(getActiveTheme(null), 'dawn');
});

test('theme: setTheme applies and persists; storage failures are non-fatal', () => {
  const { root, el } = fakeRoot();
  const storage = memoryStorage();
  assert.equal(setTheme('midnight', { storage, root: el }), 'midnight');
  assert.equal(root.dataset.theme, 'midnight');
  assert.equal(storage.data.get(THEME_STORAGE_KEY), 'midnight');

  assert.doesNotThrow(() => setTheme('sunset', { storage: throwingStorage(), root: el }));
  assert.equal(root.dataset.theme, 'sunset');
});

test('theme: toggle goes dawn -> morning -> dawn from the default', () => {
  const { root, el } = fakeRoot();
  const storage = memoryStorage();
  assert.equal(getActiveTheme(el), 'dawn');
  assert.equal(toggleDarkLightTheme({ storage, root: el }), 'morning');
  assert.equal(root.dataset.theme, 'morning');
  assert.equal(storage.data.get(THEME_STORAGE_KEY), 'morning');
  assert.equal(storage.data.get(LAST_DARK_THEME_KEY), 'dawn');
  assert.equal(toggleDarkLightTheme({ storage, root: el }), 'dawn');
  assert.equal(root.dataset.theme, 'dawn');
});

test('theme: toggle returns to the dark sky chosen with setTheme', () => {
  for (const dark of ['midnight', 'sunset'] as const) {
    const { el } = fakeRoot();
    const storage = memoryStorage();
    setTheme(dark, { storage, root: el });
    assert.equal(storage.data.get(LAST_DARK_THEME_KEY), dark);
    assert.equal(toggleDarkLightTheme({ storage, root: el }), 'morning');
    assert.equal(storage.data.get(LAST_DARK_THEME_KEY), dark, 'a light sky never overwrites it');
    assert.equal(toggleDarkLightTheme({ storage, root: el }), dark);
  }
});

test('theme: toggle remembers a dark sky that was only painted on load', () => {
  const { el } = fakeRoot();
  const storage = memoryStorage({ [THEME_STORAGE_KEY]: 'sunset' });
  initTheme({ storage, root: el });
  toggleDarkLightTheme({ storage, root: el });
  assert.equal(toggleDarkLightTheme({ storage, root: el }), 'sunset');
});

test('theme: a bad or unreadable last-dark value falls back to dawn', () => {
  for (const bad of ['neon', 'morning', '']) {
    const { root, el } = fakeRoot();
    root.dataset.theme = 'morning';
    const storage = memoryStorage({ [LAST_DARK_THEME_KEY]: bad });
    assert.equal(toggleDarkLightTheme({ storage, root: el }), 'dawn');
  }
  const { root, el } = fakeRoot();
  root.dataset.theme = 'morning';
  assert.equal(toggleDarkLightTheme({ storage: throwingStorage(), root: el }), 'dawn');
});

test('theme: initTheme re-applies the stored sky', () => {
  const { root, el } = fakeRoot();
  initTheme({ storage: memoryStorage({ [THEME_STORAGE_KEY]: 'morning' }), root: el });
  assert.equal(root.dataset.theme, 'morning');
  initTheme({ storage: memoryStorage({ [THEME_STORAGE_KEY]: 'garbage' }), root: el });
  assert.equal(root.dataset.theme, 'dawn');
});

test('theme: swatch gradient is the 180deg 4-stop sky', () => {
  assert.equal(
    skyGradientCss('sunset'),
    'linear-gradient(180deg, #2B1B4A 0%, #8A2F5E 33%, #E8554A 67%, #FFB45E 100%)'
  );
});

test('theme: index.html zero-flash script matches the theme engine', () => {
  const html = readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*?rallypos_theme[\s\S]*?)<\/script>/);
  assert.ok(match, 'inline theme script present in <head>');
  assert.ok(
    html.indexOf(match[0]) < html.indexOf('/src/main.tsx'),
    'theme script runs before the React bundle'
  );

  const run = (stored: string | null, storage?: unknown) => {
    const { root, meta } = fakeRoot();
    const doc = {
      documentElement: root,
      querySelector: (sel: string) => (sel === 'meta[name="theme-color"]' ? meta : null),
    };
    const ls = storage ?? memoryStorage(stored === null ? {} : { [THEME_STORAGE_KEY]: stored });
    new Function('localStorage', 'document', match[1])(ls, doc);
    return { theme: root.attrs['data-theme'], scheme: root.style.colorScheme, meta: meta.content };
  };

  for (const t of THEMES) {
    assert.deepEqual(run(t.id), { theme: t.id, scheme: t.colorScheme, meta: t.canvas });
  }
  assert.equal(run(null).theme, 'dawn');
  assert.equal(run('neon').theme, 'dawn');
  assert.equal(run('__proto__').theme, 'dawn');
  assert.equal(run(null, throwingStorage()).theme, 'dawn');
});
