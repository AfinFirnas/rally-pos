/**
 * Phase 14: 1:1 booth stamp badges built from preset mascot artwork.
 *
 * A preset mascot (Fox, Cat, Mecha, ...) is only an artwork template: colours
 * plus an icon. The label under the icon on the final stamp is always the
 * booth's own brand name, rendered at display time, so two booths picking the
 * same mascot still get their own distinct stamp.
 *
 * Stored stamp URLs stay plain SVG data URIs (no backend change required).
 * Legacy labelled presets are recognized by their artwork and re-rendered
 * identically. Uploaded images pass through untouched.
 */

export interface PresetMascot {
  id: string;
  /** Neutral picker label describing the artwork, never a booth name. */
  label: string;
  bg: string;
  accent: string;
  icon: string;
}

export interface PresetArtwork {
  bg: string;
  accent: string;
  icon: string;
}

export interface FittedLabel {
  lines: string[];
  fontSize: number;
}

export const PRESET_MASCOTS: readonly PresetMascot[] = [
  { id: 'kitsune', label: 'Fox', bg: '#7C3AED', accent: '#FDE047', icon: '🦊' },
  { id: 'neko', label: 'Cat', bg: '#0F766E', accent: '#5EEAD4', icon: '🐱' },
  { id: 'mecha', label: 'Mecha', bg: '#1E3A8A', accent: '#60A5FA', icon: '🤖' },
  { id: 'starlight', label: 'Swords', bg: '#BE185D', accent: '#F9A8D4', icon: '⚔️' },
  { id: 'matcha', label: 'Matcha', bg: '#15803D', accent: '#BEF264', icon: '🍵' },
  { id: 'arcade', label: 'Arcade', bg: '#334155', accent: '#38BDF8', icon: '🕹️' },
];

const SVG_PREFIX = 'data:image/svg+xml;utf8,';
const ARTWORK_RE =
  /<rect width="120" height="120" rx="22" fill="(#[0-9a-fA-F]{3,8})"\/><circle cx="60" cy="(?:54|50)" r="34" fill="(#[0-9a-fA-F]{3,8})" opacity="0\.22"\/><circle[^>]*stroke-dasharray="6 4"\/><text x="60" y="(?:64|60)"[^>]*>([^<]+)<\/text>/;

const LABEL_MAX_WIDTH = 104;
const LABEL_MAX_FONT = 13;
const LABEL_MIN_FONT = 8.5;
const LABEL_MAX_CHARS = 64;
const ONE_LINE_MIN_FONT = 10.5;
const TWO_LINE_MAX_FONT = 11;
const CHAR_WIDTH_EM = 0.6;
const LABEL_BOTTOM_Y = 111;
const LINE_HEIGHT_RATIO = 1.12;

const round = (n: number): number => Math.round(n * 10) / 10;

const escapeXml = (value: string): string =>
  value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

const toDataUri = (svg: string): string => `${SVG_PREFIX}${encodeURIComponent(svg)}`;

function decodeSvgDataUri(url: string): string | null {
  if (!url.startsWith(SVG_PREFIX)) return null;
  try {
    return decodeURIComponent(url.slice(SVG_PREFIX.length));
  } catch {
    return null;
  }
}

/** Extracts preset artwork from a stamp URL, or null for uploaded/external images. */
export function parsePresetArtwork(url: string | null | undefined): PresetArtwork | null {
  if (!url) return null;
  const svg = decodeSvgDataUri(url);
  if (!svg) return null;
  const match = svg.match(ARTWORK_RE);
  if (!match) return null;
  return { bg: match[1], accent: match[2], icon: match[3] };
}

/** Matches a stamp URL back to its picker mascot ID (including legacy labelled presets). */
export function matchPresetMascotId(url: string | null | undefined): string | null {
  const art = parsePresetArtwork(url);
  if (!art) return null;
  const hit = PRESET_MASCOTS.find(
    (preset) => preset.bg.toLowerCase() === art.bg.toLowerCase() && preset.icon === art.icon
  );
  return hit?.id ?? null;
}

const estimateWidth = (text: string, fontSize: number): number =>
  text.length * fontSize * CHAR_WIDTH_EM;

const fontSizeForLength = (longestChars: number): number =>
  Math.min(LABEL_MAX_FONT, LABEL_MAX_WIDTH / Math.max(1, longestChars * CHAR_WIDTH_EM));

function clampLine(line: string, fontSize: number): string {
  if (estimateWidth(line, fontSize) <= LABEL_MAX_WIDTH) return line;
  const maxChars = Math.max(1, Math.floor(LABEL_MAX_WIDTH / (fontSize * CHAR_WIDTH_EM)) - 1);
  return `${line.slice(0, maxChars).trimEnd()}…`;
}

function findBalancedSplit(words: string[]): [string, string] {
  let bestPair: [string, string] = [words.join(' '), ''];
  let shortestMaxLine = Infinity;

  for (let i = 1; i < words.length; i += 1) {
    const first = words.slice(0, i).join(' ');
    const second = words.slice(i).join(' ');
    const longest = Math.max(first.length, second.length);
    if (longest < shortestMaxLine) {
      bestPair = [first, second];
      shortestMaxLine = longest;
    }
  }

  return bestPair;
}

/**
 * Fits a brand name into up to 2 centered lines with the largest readable font.
 * Long names wrap at a balanced word boundary and clamp with an ellipsis if needed.
 */
export function fitBrandLabel(raw: string): FittedLabel {
  const normalized = raw.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX_CHARS);
  if (!normalized) return { lines: [], fontSize: LABEL_MAX_FONT };

  const oneLineFont = fontSizeForLength(normalized.length);
  const words = normalized.split(' ');

  if (oneLineFont >= ONE_LINE_MIN_FONT || words.length === 1) {
    const fontSize = Math.max(LABEL_MIN_FONT, oneLineFont);
    return { lines: [clampLine(normalized, fontSize)], fontSize: round(fontSize) };
  }

  const [lineA, lineB] = findBalancedSplit(words);
  const longest = Math.max(lineA.length, lineB.length);
  const fontSize = Math.max(LABEL_MIN_FONT, Math.min(TWO_LINE_MAX_FONT, fontSizeForLength(longest)));

  return {
    lines: [clampLine(lineA, fontSize), clampLine(lineB, fontSize)],
    fontSize: round(fontSize),
  };
}

function renderArtworkLayers(art: PresetArtwork, hasLabel: boolean): string {
  const circleY = hasLabel ? 50 : 54;
  const iconY = hasLabel ? 60 : 64;
  return (
    `<rect width="120" height="120" rx="22" fill="${art.bg}"/>` +
    `<circle cx="60" cy="${circleY}" r="34" fill="${art.accent}" opacity="0.22"/>` +
    `<circle cx="60" cy="${circleY}" r="28" fill="none" stroke="${art.accent}" stroke-width="4" stroke-dasharray="6 4"/>` +
    `<text x="60" y="${iconY}" font-size="34" text-anchor="middle" dominant-baseline="middle">${art.icon}</text>`
  );
}

/** Label-less preset template stored by Booth Setup when a mascot is picked. */
export function presetTemplateUrl(preset: PresetArtwork): string {
  return toDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">${renderArtworkLayers(preset, false)}</svg>`
  );
}

/** Renders the finished 1:1 stamp with preset artwork and the booth's brand name. */
export function renderPresetStamp(art: PresetArtwork, brandName: string): string {
  const { lines, fontSize } = fitBrandLabel(brandName);
  if (lines.length === 0) return presetTemplateUrl(art);

  const lineHeight = round(fontSize * LINE_HEIGHT_RATIO);
  const firstY = round(LABEL_BOTTOM_Y - lineHeight * (lines.length - 1));
  const tspans = lines
    .map(
      (line, index) =>
        `<tspan x="60" y="${round(firstY + index * lineHeight)}">${escapeXml(line)}</tspan>`
    )
    .join('');

  const labelMarkup =
    `<text font-family="system-ui,-apple-system,'Segoe UI',sans-serif" font-weight="800" ` +
    `font-size="${fontSize}" fill="#ffffff" text-anchor="middle">${tspans}</text>`;

  return toDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" role="img" aria-label="${escapeXml(
      brandName.trim()
    )}">${renderArtworkLayers(art, true)}${labelMarkup}</svg>`
  );
}

/**
 * Resolves a booth's stamp image. Preset artwork is rendered with the booth's
 * brand name underneath; uploaded and external URLs pass through untouched.
 */
export function resolveStampImage(
  url: string | null | undefined,
  brandName: string
): string | null {
  if (!url) return null;
  const art = parsePresetArtwork(url);
  return art ? renderPresetStamp(art, brandName) : url;
}

/** Generates a safe SVG fallback badge using booth initials and booth number. */
export function makeFallbackBoothBadge(boothNumber: string, boothName: string): string {
  const initials =
    boothName
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase() ?? '')
      .join('') || 'BOOTH';

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">` +
    `<rect width="120" height="120" rx="22" fill="#1e293b"/>` +
    `<text x="60" y="56" font-family="system-ui,sans-serif" font-weight="800" font-size="28" fill="#a5b4fc" text-anchor="middle">${escapeXml(initials)}</text>` +
    `<text x="60" y="96" font-family="monospace" font-weight="700" font-size="14" fill="#34d399" text-anchor="middle">${escapeXml(boothNumber)}</text>` +
    `</svg>`;

  return toDataUri(svg);
}

/** Resolves a booth stamp image, falling back to an initials badge if missing. */
export function resolveBoothStampImage(
  url: string | null | undefined,
  boothNumber: string,
  boothName: string
): string {
  return resolveStampImage(url, boothName) || makeFallbackBoothBadge(boothNumber, boothName);
}