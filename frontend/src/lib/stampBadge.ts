/**
 * Phase 14: 1:1 booth stamp badges built from preset mascot artwork.
 *
 * A preset mascot (Fox, Cat, Mecha, ...) is only an artwork TEMPLATE: colours
 * plus an icon. The label under the icon on the final stamp is always the
 * booth's own brand name, rendered at display time, so two booths that pick the
 * same mascot still get their own stamp ("Kitsune Ink Studio", not "KITSUNE").
 *
 * Stored stamp URLs stay plain SVG data URIs (the backend needs no change).
 * Older presets saved with a baked-in label ("KITSUNE", "MECHA", ...) are
 * recognised by their artwork and re-rendered the same way, so existing booths
 * update without a data migration. Uploaded images pass through untouched.
 */

export interface PresetMascot {
  id: string;
  /** Neutral picker label: what the artwork is, never a booth name. */
  label: string;
  bg: string;
  accent: string;
  icon: string;
}

export const PRESET_MASCOTS: readonly PresetMascot[] = [
  { id: 'kitsune', label: 'Fox', bg: '#7C3AED', accent: '#FDE047', icon: '🦊' },
  { id: 'neko', label: 'Cat', bg: '#0F766E', accent: '#5EEAD4', icon: '🐱' },
  { id: 'mecha', label: 'Mecha', bg: '#1E3A8A', accent: '#60A5FA', icon: '🤖' },
  { id: 'starlight', label: 'Swords', bg: '#BE185D', accent: '#F9A8D4', icon: '⚔️' },
  { id: 'matcha', label: 'Matcha', bg: '#15803D', accent: '#BEF264', icon: '🍵' },
  { id: 'arcade', label: 'Arcade', bg: '#334155', accent: '#38BDF8', icon: '🕹️' },
];

export interface PresetArtwork {
  bg: string;
  accent: string;
  icon: string;
}

const SVG_PREFIX = 'data:image/svg+xml;utf8,';
// The shared preset artwork: rounded square, halo circle, dashed ring, icon.
const ARTWORK_RE =
  /<rect width="120" height="120" rx="22" fill="(#[0-9a-fA-F]{3,8})"\/><circle cx="60" cy="(?:54|50)" r="34" fill="(#[0-9a-fA-F]{3,8})" opacity="0\.22"\/><circle[^>]*stroke-dasharray="6 4"\/><text x="60" y="(?:64|60)"[^>]*>([^<]+)<\/text>/;

const escapeXml = (value: string) =>
  value.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

function decodeSvgDataUri(url: string): string | null {
  if (!url.startsWith(SVG_PREFIX)) return null;
  try {
    return decodeURIComponent(url.slice(SVG_PREFIX.length));
  } catch {
    return null;
  }
}

/** The preset artwork inside a stamp URL, or null for uploads / other images. */
export function parsePresetArtwork(url: string | null | undefined): PresetArtwork | null {
  if (!url) return null;
  const svg = decodeSvgDataUri(url);
  if (!svg) return null;
  const m = svg.match(ARTWORK_RE);
  if (!m) return null;
  return { bg: m[1], accent: m[2], icon: m[3] };
}

/** Which picker mascot a stamp URL was made from (matches legacy labelled ones too). */
export function matchPresetMascotId(url: string | null | undefined): string | null {
  const art = parsePresetArtwork(url);
  if (!art) return null;
  const hit = PRESET_MASCOTS.find(
    (p) => p.bg.toLowerCase() === art.bg.toLowerCase() && p.icon === art.icon
  );
  return hit?.id ?? null;
}

// --------------------------------------------------------------------------
// Brand-name label fitting (inside a 120 x 120 viewBox)
// --------------------------------------------------------------------------

const LABEL_MAX_WIDTH = 104;
const LABEL_MAX_FONT = 13;
const LABEL_MIN_FONT = 8.5;
const LABEL_MAX_CHARS = 64;
// Average advance of bold system-ui glyphs, as a share of the font size.
const CHAR_WIDTH_EM = 0.6;

export interface FittedLabel {
  lines: string[];
  fontSize: number;
}

const widthOf = (text: string, fontSize: number) => text.length * fontSize * CHAR_WIDTH_EM;
const fontFor = (longest: number) =>
  Math.min(LABEL_MAX_FONT, LABEL_MAX_WIDTH / Math.max(1, longest * CHAR_WIDTH_EM));

function clampLine(line: string, fontSize: number): string {
  if (widthOf(line, fontSize) <= LABEL_MAX_WIDTH) return line;
  const maxChars = Math.max(1, Math.floor(LABEL_MAX_WIDTH / (fontSize * CHAR_WIDTH_EM)) - 1);
  return `${line.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Up to 2 centred lines with the largest font that fits. Long names wrap at a
 * word boundary ("Starlight Cosplay | Props"); anything still too long is
 * clamped with an ellipsis instead of overflowing the badge.
 */
export function fitBrandLabel(raw: string): FittedLabel {
  const name = raw.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX_CHARS);
  if (!name) return { lines: [], fontSize: LABEL_MAX_FONT };

  const oneLineFont = fontFor(name.length);
  const words = name.split(' ');
  if (oneLineFont >= 10.5 || words.length === 1) {
    const fontSize = Math.max(LABEL_MIN_FONT, oneLineFont);
    return { lines: [clampLine(name, fontSize)], fontSize: round(fontSize) };
  }

  // Best 2-line split: the one whose longer line is shortest.
  let best: [string, string] = [name, ''];
  let bestLongest = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const longest = Math.max(a.length, b.length);
    if (longest < bestLongest) {
      best = [a, b];
      bestLongest = longest;
    }
  }
  // Two lines must also fit vertically under the mascot: cap at 11.
  const fontSize = Math.max(LABEL_MIN_FONT, Math.min(11, fontFor(bestLongest)));
  return { lines: best.map((l) => clampLine(l, fontSize)), fontSize: round(fontSize) };
}

const round = (n: number) => Math.round(n * 10) / 10;

// --------------------------------------------------------------------------
// SVG rendering
// --------------------------------------------------------------------------

function artworkSvg(art: PresetArtwork, withLabel: boolean): string {
  // With a label the mascot sits a little higher to leave room for 2 lines.
  const cy = withLabel ? 50 : 54;
  const ty = withLabel ? 60 : 64;
  return (
    `<rect width="120" height="120" rx="22" fill="${art.bg}"/>` +
    `<circle cx="60" cy="${cy}" r="34" fill="${art.accent}" opacity="0.22"/>` +
    `<circle cx="60" cy="${cy}" r="28" fill="none" stroke="${art.accent}" stroke-width="4" stroke-dasharray="6 4"/>` +
    `<text x="60" y="${ty}" font-size="34" text-anchor="middle" dominant-baseline="middle">${art.icon}</text>`
  );
}

const toDataUri = (svg: string) => `${SVG_PREFIX}${encodeURIComponent(svg)}`;

/** A label-less preset template: what Booth Setup stores for a picked mascot. */
export function presetTemplateUrl(preset: PresetArtwork): string {
  return toDataUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">${artworkSvg(preset, false)}</svg>`);
}

/** The finished 1:1 stamp: preset artwork with the brand name underneath. */
export function renderPresetStamp(art: PresetArtwork, brandName: string): string {
  const { lines, fontSize } = fitBrandLabel(brandName);
  if (lines.length === 0) return presetTemplateUrl(art);
  const lineHeight = round(fontSize * 1.12);
  // Bottom-anchored: the last line's baseline sits at y=111.
  const firstY = round(111 - lineHeight * (lines.length - 1));
  const tspans = lines
    .map((line, i) => `<tspan x="60" y="${round(firstY + i * lineHeight)}">${escapeXml(line)}</tspan>`)
    .join('');
  const label =
    `<text font-family="system-ui,-apple-system,'Segoe UI',sans-serif" font-weight="800" ` +
    `font-size="${fontSize}" fill="#ffffff" text-anchor="middle">${tspans}</text>`;
  return toDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" role="img" aria-label="${escapeXml(
      brandName.trim()
    )}">${artworkSvg(art, true)}${label}</svg>`
  );
}

/**
 * The image to show for a booth's stamp. Preset artwork gets the booth's
 * brand name underneath; uploads and other images are returned as they are.
 */
export function resolveStampImage(url: string | null | undefined, brandName: string): string | null {
  if (!url) return null;
  const art = parsePresetArtwork(url);
  return art ? renderPresetStamp(art, brandName) : url;
}
