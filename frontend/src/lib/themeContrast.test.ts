// WCAG 2.2 AA guard rails for the Sky Hours tokens in src/index.css. Parses the
// per-[data-theme] blocks and checks the pairs the UI actually renders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { THEMES, skyGradientCss, type ThemeId } from './theme';

const css = readFileSync(path.join(process.cwd(), 'src', 'index.css'), 'utf8');

/** First token block for each theme (the @supports override comes later). */
function themeVars(id: ThemeId): Map<string, string> {
  const re = new RegExp(`\\[data-theme='${id}'\\]\\s*\\{([^}]*)\\}`);
  const block = css.match(re);
  assert.ok(block, `token block for ${id}`);
  const vars = new Map<string, string>();
  for (const m of block[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars.set(m[1], m[2].trim());
  return vars;
}

type Rgb = [number, number, number];

function parseColor(value: string): Rgb {
  const v = value.trim().toLowerCase();
  if (v.startsWith('#')) {
    const n = parseInt(v.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const parts = v.split(/\s+/).map(Number);
  assert.equal(parts.length, 3, `rgb triplet: ${value}`);
  return parts as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function get(vars: Map<string, string>, name: string): Rgb {
  const v = vars.get(name);
  assert.ok(v, `missing ${name}`);
  return parseColor(v);
}

const IDS = THEMES.map((t) => t.id);

function expectAA(id: ThemeId, fg: string, bg: string, min = 4.5) {
  const vars = themeVars(id);
  const ratio = contrast(get(vars, fg), get(vars, bg));
  assert.ok(ratio >= min, `${id}: ${fg} on ${bg} is ${ratio.toFixed(2)}:1 (< ${min}:1)`);
}

test('contrast: body, muted and dim text clear 4.5:1 on cards in every sky', () => {
  for (const id of IDS) {
    for (const fg of ['--text-primary', '--text-secondary', '--text-muted']) {
      expectAA(id, fg, '--bg-surface-1');
    }
    expectAA(id, '--tm-ink-dim', '--tm-surface');
    expectAA(id, '--tm-brand-highlight', '--tm-surface');
  }
});

test('contrast: text-primary clears 4.5:1 on every stop of the page canvas', () => {
  for (const id of IDS) {
    const vars = themeVars(id);
    const gradient = vars.get('--sky-gradient') ?? '';
    const stops = gradient.match(/#[0-9a-f]{6}/gi) ?? [];
    assert.equal(stops.length, 4, `${id} canvas has 4 stops`);
    for (const stop of stops) {
      const ratio = contrast(get(vars, '--text-primary'), parseColor(stop));
      assert.ok(ratio >= 4.5, `${id}: text-primary on ${stop} is ${ratio.toFixed(2)}:1`);
    }
  }
});

test('contrast: medal pills, avatar initials and disabled buttons stay legible', () => {
  for (const id of IDS) {
    for (const medal of ['gold', 'silver', 'bronze']) {
      expectAA(id, `--tm-medal-${medal}-ink`, `--tm-medal-${medal}-bg`);
    }
    expectAA(id, '--tm-accent-strong', '--tm-accent-soft');
    expectAA(id, '--tm-disabled-ink', '--tm-disabled-bg');
  }
});

test('Morning Haze: darker accent, explicit tokens from the WCAG audit', () => {
  const vars = themeVars('morning');
  assert.equal(vars.get('--accent-primary'), '#1e67b8');
  assert.equal(vars.get('--accent-primary-hover'), '#175296');
  assert.equal(vars.get('--tm-brand'), '30 103 184');
  assert.ok(contrast([255, 255, 255], get(vars, '--accent-primary')) >= 5.5);
  assert.ok(contrast([255, 255, 255], get(vars, '--accent-primary-hover')) >= 7);
  expectAA('morning', '--tm-on-brand', '--tm-brand');

  assert.equal(vars.get('--border-subtle'), 'rgba(51, 65, 85, 0.22)');
  assert.equal(vars.get('--border-strong'), 'rgba(51, 65, 85, 0.42)');
  assert.equal(
    vars.get('--card-shadow'),
    '0 1px 3px rgba(15, 23, 42, 0.08), 0 4px 12px rgba(15, 23, 42, 0.04)'
  );
  assert.equal(vars.get('--tm-line'), '51 65 85');
  assert.equal(vars.get('--tm-line-alpha'), '0.22');

  assert.deepEqual(get(vars, '--tm-accent-soft'), parseColor('#dbeafe'));
  assert.deepEqual(get(vars, '--tm-accent-strong'), parseColor('#1e40af'));
  assert.deepEqual(get(vars, '--tm-disabled-bg'), parseColor('#e2e8f0'));
  assert.deepEqual(get(vars, '--tm-disabled-line'), parseColor('#cbd5e1'));
  assert.deepEqual(get(vars, '--tm-disabled-ink'), parseColor('#475569'));
  assert.deepEqual(get(vars, '--tm-medal-gold-ink'), parseColor('#b45309'));
  assert.deepEqual(get(vars, '--tm-medal-silver-ink'), parseColor('#334155'));
  assert.deepEqual(get(vars, '--tm-medal-bronze-ink'), parseColor('#9a3412'));
  assert.equal(vars.get('--chart-bar-alt'), '#0d9488');
});

test('Morning Haze: quiet buttons get a filled container and slate border', () => {
  assert.match(
    css,
    /\[data-theme='morning'\] \.tm-btn-ghost,\s*\[data-theme='morning'\] \.tm-btn-secondary \{\s*background-color: #f1f5f9;\s*border-color: #94a3b8;/
  );
});

test('Sunset Fire: deep twilight canvas, vivid sky kept for the swatch', () => {
  const vars = themeVars('sunset');
  assert.equal(
    vars.get('--sky-gradient'),
    'linear-gradient(180deg, #1b1130 0%, #3a1a42 35%, #662441 70%, #8a353b 100%)'
  );
  const vivid = 'linear-gradient(180deg, #2b1b4a 0%, #8a2f5e 33%, #e8554a 67%, #ffb45e 100%)';
  assert.equal(vars.get('--sky-swatch'), vivid);
  // The Settings picker swatch is built from THEMES stops: still the vivid sky.
  assert.equal(skyGradientCss('sunset').toLowerCase(), vivid);
});

test('Midnight: muted text lifted to #7F93B2 (~6:1 on #0A1024)', () => {
  const vars = themeVars('midnight');
  assert.equal(vars.get('--text-muted'), '#7f93b2');
  assert.deepEqual(get(vars, '--tm-ink-dim'), parseColor('#7f93b2'));
  const ratio = contrast(parseColor('#7f93b2'), parseColor('#0a1024'));
  assert.ok(ratio >= 6, `ratio ${ratio.toFixed(2)}`);
});

test('noise overlay only on the dark gradient skies; motion honours reduced-motion', () => {
  for (const id of IDS) {
    const noise = themeVars(id).get('--sky-noise');
    assert.equal(noise, id === 'dawn' || id === 'midnight' ? 'var(--noise-svg)' : 'none', id);
  }
  assert.match(css, /--noise-svg:[^;]*opacity='0\.015'/);
  const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/);
  assert.ok(reduced, 'reduced-motion block');
  for (const cls of ['motion-panel', 'motion-fade', 'motion-pop', 'motion-enter', 'motion-toast']) {
    assert.ok(reduced[1].includes(`.${cls}`), `${cls} disabled under reduced motion`);
  }
});
