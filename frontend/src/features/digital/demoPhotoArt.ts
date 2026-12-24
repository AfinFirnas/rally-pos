/**
 * Placeholder photography for the Demo Mode photo packs: every shot is one
 * generated SVG (sky, set, cosplayer silhouette, light, bokeh). The preview is
 * the SVG itself, the "original" a full-size JPEG rendered from it on demand.
 */
import { DEMO_SHOTS, demoShotSize, type DemoFraming, type DemoShot } from '../../db/seedPhotoPacks';

export interface DemoArt {
  svg: string;
  width: number;
  height: number;
}

interface Palette {
  /** Top to bottom. */
  sky: [string, string, string, string];
  light: string;
  accent: string;
  shade: string;
}

const PALETTES: Record<DemoShot['palette'], Palette> = {
  twilight: { sky: ['#1c1245', '#5a2b82', '#d4577c', '#ffb777'], light: '#ffe2b0', accent: '#ff7d5c', shade: '#160c2e' },
  ember: { sky: ['#1d0a16', '#5f1c2c', '#c64a33', '#ffc473'], light: '#ffe6b8', accent: '#ffcf5c', shade: '#1a0810' },
  bluehour: { sky: ['#071032', '#173268', '#3b78b8', '#a9dcf2'], light: '#e8f7ff', accent: '#ffd27a', shade: '#050b22' },
  jade: { sky: ['#04201f', '#0d4a45', '#2f8f78', '#c9eeb0'], light: '#f2ffd9', accent: '#ffb35c', shade: '#03150f' },
  neon: { sky: ['#0a0722', '#2a1160', '#a3239b', '#3cc8ee'], light: '#d8f6ff', accent: '#ff5fc4', shade: '#070416' },
  rose: { sky: ['#2b1236', '#7c2f62', '#e8789b', '#ffd9c7'], light: '#fff1e2', accent: '#ff9db5', shade: '#210b26' },
};

/** Small deterministic random numbers, so a photo looks the same every time. */
function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const n = (value: number) => Math.round(value * 10) / 10;
const repeat = (count: number, draw: (index: number) => string) => Array.from({ length: count }, (_, i) => draw(i)).join('');

// ---------------------------------------------------------------------------
// Set
// ---------------------------------------------------------------------------
function torii(cx: number, base: number, size: number, fill: string, edge: string): string {
  const s = size / 100;
  const x = (v: number) => n(cx + v * s);
  const y = (v: number) => n(base - v * s);
  return (
    `<g fill="${fill}">` +
    `<path d="M${x(-34)} ${y(0)}L${x(-29)} ${y(92)}h${n(7 * s)}L${x(-25)} ${y(0)}zM${x(34)} ${y(0)}L${x(29)} ${y(92)}h${n(-7 * s)}L${x(25)} ${y(0)}z"/>` +
    `<path d="M${x(-41)} ${y(72)}h${n(82 * s)}v${n(-6 * s)}h${n(-82 * s)}z"/><path d="M${x(-4)} ${y(90)}h${n(8 * s)}v${n(18 * s)}h${n(-8 * s)}z"/>` +
    `<path d="M${x(-54)} ${y(106)}Q${x(0)} ${y(92)} ${x(54)} ${y(106)}L${x(50)} ${y(93)}Q${x(0)} ${y(84)} ${x(-50)} ${y(93)}z"/></g>` +
    `<path d="M${x(-54)} ${y(106)}Q${x(0)} ${y(92)} ${x(54)} ${y(106)}" fill="none" stroke="${edge}" stroke-width="${n(1.4 * s)}" opacity=".75"/>`
  );
}

function backdrop(shot: DemoShot, w: number, h: number, p: Palette, random: () => number): string {
  const glowX = shot.flip ? w * 0.3 : w * 0.68;
  const horizon = h * 0.8;
  const ground = `<rect y="${n(horizon)}" width="${w}" height="${n(h - horizon)}" fill="url(#ground)"/>`;
  const orb = (r: number, cy: number) =>
    `<circle cx="${n(glowX)}" cy="${n(cy)}" r="${n(r * 2.6)}" fill="url(#halo)"/><circle cx="${n(glowX)}" cy="${n(cy)}" r="${n(r)}" fill="${p.light}" opacity=".92"/>`;
  const stars = (count: number) =>
    repeat(count, () => `<circle cx="${n(random() * w)}" cy="${n(random() * h * 0.62)}" r="${n(1 + random() * 3)}" fill="${p.light}" opacity="${n(0.3 + random() * 0.7)}"/>`);

  switch (shot.scene) {
    case 'shrine':
      return (
        orb(h * 0.09, h * 0.46) +
        `<path d="M0 ${n(h * 0.72)}Q${n(w * 0.25)} ${n(h * 0.58)} ${n(w * 0.5)} ${n(h * 0.7)}T${w} ${n(h * 0.64)}V${h}H0z" fill="${p.shade}" opacity=".38"/>` +
        ground +
        torii(w * 0.5, h * 0.84, Math.min(w * 1.02, h * 0.72), '#a5352b', p.light) +
        repeat(5, (i) => `<rect x="${n(w * (0.2 - i * 0.04))}" y="${n(h * (0.84 + i * 0.034))}" width="${n(w * (0.6 + i * 0.08))}" height="${n(h * 0.03)}" fill="${p.shade}" opacity="${n(0.35 + i * 0.1)}"/>`)
      );
    case 'moon':
      return (
        stars(60) +
        orb(Math.min(w, h) * 0.27, h * 0.36) +
        repeat(5, (i) => `<ellipse cx="${n(random() * w)}" cy="${n(h * (0.42 + i * 0.07))}" rx="${n(w * (0.3 + random() * 0.3))}" ry="${n(h * 0.016)}" fill="${p.sky[2]}" opacity=".4"/>`) +
        `<path d="M0 ${n(h * 0.78)}C${n(w * 0.2)} ${n(h * 0.7)} ${n(w * 0.35)} ${n(h * 0.8)} ${n(w * 0.55)} ${n(h * 0.75)}S${n(w * 0.85)} ${n(h * 0.7)} ${w} ${n(h * 0.77)}V${h}H0z" fill="${p.shade}" opacity=".7"/>` +
        ground
      );
    case 'lanterns':
      return (
        repeat(3, (row) => {
          const y0 = h * (0.08 + row * 0.15);
          const size = Math.min(w, h) * (0.105 - row * 0.022);
          const count = 5 + row * 2;
          const sag = h * 0.05;
          const lantern = (i: number) => {
            const t = (i + 0.5) / count;
            const x = w * t;
            const y = y0 + sag * 4 * t * (1 - t);
            return `<circle cx="${n(x)}" cy="${n(y + size * 0.8)}" r="${n(size * 1.9)}" fill="url(#halo)" opacity=".7"/><rect x="${n(x - size * 0.42)}" y="${n(y)}" width="${n(size * 0.84)}" height="${n(size * 1.4)}" rx="${n(size * 0.36)}" fill="url(#lantern)"/><path d="M${n(x - size * 0.25)} ${n(y)}h${n(size * 0.5)}M${n(x - size * 0.25)} ${n(y + size * 1.4)}h${n(size * 0.5)}" stroke="${p.shade}" stroke-width="${n(size * 0.1)}"/>`;
          };
          return `<path d="M0 ${n(y0)}Q${n(w / 2)} ${n(y0 + sag * 2)} ${w} ${n(y0)}" fill="none" stroke="${p.shade}" stroke-width="4" opacity=".7"/>${repeat(count, lantern)}`;
        }) + ground
      );
    case 'stage':
      return (
        repeat(6, (i) => {
          const top = w * (0.05 + i * 0.18);
          const bottom = w * (0.5 + (random() - 0.5) * 1.1);
          return `<path d="M${n(top - 14)} 0h28L${n(bottom + w * 0.13)} ${n(horizon)}H${n(bottom - w * 0.13)}z" fill="${i % 2 ? p.accent : p.light}" opacity=".16"/>`;
        }) +
        ground +
        `<ellipse cx="${n(w / 2)}" cy="${n(h * 0.88)}" rx="${n(w * 0.48)}" ry="${n(h * 0.055)}" fill="${p.light}" opacity=".32"/>`
      );
    case 'city':
      return (
        orb(h * 0.06, h * 0.2) +
        repeat(2, (layer) =>
          repeat(9 + layer * 2, (i) => {
            const bw = w / (8 + layer * 2);
            const bh = h * (0.24 + random() * 0.32 - layer * 0.08);
            const x = i * bw - bw * 0.3;
            const windows = repeat(8, () => `<rect x="${n(x + bw * (0.12 + Math.floor(random() * 4) * 0.2))}" y="${n(horizon - bh + bh * 0.1 * (1 + Math.floor(random() * 8)))}" width="${n(bw * 0.1)}" height="${n(bh * 0.035)}" fill="${random() > 0.5 ? p.accent : p.light}" opacity=".8"/>`);
            return `<rect x="${n(x)}" y="${n(horizon - bh)}" width="${n(bw * 0.92)}" height="${n(bh)}" fill="${p.shade}" opacity="${layer ? 0.9 : 0.5}"/>${windows}`;
          })
        ) +
        ground
      );
    case 'stars':
      return (
        `<ellipse cx="${n(glowX)}" cy="${n(h * 0.38)}" rx="${n(w * 0.7)}" ry="${n(h * 0.3)}" fill="url(#halo)"/>` +
        stars(150) +
        repeat(4, () => {
          const x = random() * w;
          const y = random() * h * 0.4;
          return `<path d="M${n(x)} ${n(y)}l${n(w * 0.16)} ${n(h * 0.06)}" stroke="${p.light}" stroke-width="4" stroke-linecap="round" opacity=".55"/>`;
        }) +
        ground
      );
  }
}

// ---------------------------------------------------------------------------
// Cosplayer (feet at 0,0; about 1000 units tall)
// ---------------------------------------------------------------------------
const FOX = (p: Palette) =>
  // Tails, long hair, furisode, obi, head with fox ears.
  `<path d="M60 -330C230 -300 390 -420 380 -600C375 -690 300 -720 290 -640C280 -540 200 -470 80 -470z" fill="url(#body)"/><path d="M380 -600C375 -690 300 -720 290 -640C285 -590 262 -555 232 -528C300 -520 372 -540 380 -600z" fill="${p.light}" opacity=".8"/>` +
  `<path d="M-78 -850C-140 -700 -150 -520 -112 -400L112 -400C150 -520 140 -700 78 -850z" fill="${p.shade}"/>` +
  `<path d="M-52 -740C-110 -725 -130 -690 -142 -640L-232 -250L-120 -215L-92 -430L-128 0L128 0L92 -430L120 -215L232 -250L142 -640C130 -690 110 -725 52 -740z" fill="url(#body)"/>` +
  `<path d="M-52 -740L8 -520L52 -740L30 -745L4 -640L-28 -745z" fill="${p.light}" opacity=".85"/>` +
  `<path d="M-99 -548L99 -548L93 -440L-93 -440z" fill="${p.accent}"/><path d="M-97 -506L97 -506" stroke="${p.light}" stroke-width="10"/>` +
  `<path d="M-232 -250L-120 -215L-126 -262L-222 -292zM232 -250L120 -215L126 -262L222 -292zM-126 -36L126 -36L128 0L-128 0z" fill="${p.accent}" opacity=".85"/>` +
  `<path d="M-24 -770h48v44h-48z" fill="#e8b795"/><ellipse cy="-832" rx="62" ry="76" fill="#f3c9a8"/>` +
  `<path d="M-74 -800C-92 -920 -40 -944 0 -944S92 -920 74 -800C60 -852 40 -880 8 -884C-10 -860 -52 -856 -74 -800z" fill="${p.shade}"/>` +
  `<path d="M-72 -902L-98 -1032L-14 -938zM72 -902L98 -1032L14 -938z" fill="${p.shade}"/><path d="M-66 -920L-82 -996L-32 -938zM66 -920L82 -996L32 -938z" fill="${p.accent}"/>` +
  `<path d="M-36 -826q14 -10 26 0M10 -826q14 -10 26 0" stroke="${p.shade}" stroke-width="6" fill="none" stroke-linecap="round"/><path d="M-10 -786q10 7 20 0" stroke="#b34a45" stroke-width="6" fill="none" stroke-linecap="round"/>` +
  `<path d="M-142 -640L-232 -250M-52 -740C-110 -725 -130 -690 -142 -640" stroke="${p.light}" stroke-width="7" fill="none" opacity=".75" stroke-linecap="round"/>`;

const KNIGHT = (p: Palette) =>
  // Cape, sword, armor with light strips, head with a star clip.
  `<path d="M-70 -760C-210 -560 -290 -260 -300 -20C-180 -70 -90 -30 0 -40S190 -60 270 -10C260 -260 200 -560 70 -760z" fill="url(#body)"/>` +
  `<path d="M176 -470L300 -1090L326 -1110L330 -1080L208 -462z" fill="${p.light}"/><path d="M140 -480L246 -456L242 -434L136 -458z" fill="${p.accent}"/><path d="M182 -450L170 -372L190 -368L204 -446z" fill="${p.shade}"/>` +
  `<path d="M-84 -430L-104 0L-20 0L-4 -380L10 -380L22 0L104 0L84 -430z" fill="${p.shade}"/><path d="M-104 -210L-22 -210L-20 0L-104 0zM22 -210L104 -210L104 0L22 0z" fill="#5d6a8c"/>` +
  `<path d="M-92 -740L92 -740L104 -560L78 -400L-78 -400L-104 -560z" fill="#7482a6"/><path d="M0 -730L46 -640L0 -500L-46 -640z" fill="${p.accent}"/><path d="M-84 -440h168v-34h-168z" fill="${p.shade}"/>` +
  `<path d="M-92 -740C-160 -740 -176 -690 -170 -640L-110 -640zM92 -740C160 -740 176 -690 170 -640L110 -640z" fill="#a4b1d0"/>` +
  `<path d="M-168 -640L-190 -420L-140 -410L-112 -630zM168 -640L212 -480L166 -452L112 -630z" fill="${p.shade}"/><path d="M-190 -520L-142 -512L-146 -410L-196 -420z" fill="#5d6a8c"/>` +
  `<path d="M-104 -150h84M22 -150h82M-92 -590h40M52 -590h40" stroke="${p.accent}" stroke-width="9" stroke-linecap="round"/>` +
  `<path d="M-22 -780h44v46h-44z" fill="#d9a585"/><ellipse cy="-836" rx="60" ry="74" fill="#efc1a0"/>` +
  `<path d="M-78 -760C-104 -900 -60 -950 0 -950S104 -900 78 -760C66 -800 62 -850 36 -884C6 -858 -40 -862 -58 -840C-64 -810 -66 -786 -78 -760z" fill="${p.light}"/>` +
  `<path d="M48 -912l9 20 22 2 -16 15 5 22 -20 -12 -19 12 5 -22 -17 -15 22 -2z" fill="${p.accent}"/>` +
  `<path d="M-36 -830q14 -10 26 0M10 -830q14 -10 26 0" stroke="${p.shade}" stroke-width="6" fill="none" stroke-linecap="round"/><path d="M-10 -790q10 6 20 0" stroke="#a8504a" stroke-width="6" fill="none" stroke-linecap="round"/>` +
  `<path d="M-70 -760C-210 -560 -290 -260 -300 -20" stroke="${p.light}" stroke-width="7" fill="none" opacity=".7" stroke-linecap="round"/>`;

/** Height of the figure relative to the frame, and where its feet are. */
const FRAMINGS: Record<DemoFraming, { height: number; feet: number; x: number }> = {
  full: { height: 0.66, feet: 0.93, x: 0.5 },
  half: { height: 1.15, feet: 1.36, x: 0.5 },
  close: { height: 2.05, feet: 2.3, x: 0.5 },
  wide: { height: 0.62, feet: 0.94, x: 0.34 },
};

function figure(shot: DemoShot, w: number, h: number, p: Palette): string {
  const framing = FRAMINGS[shot.framing];
  const scale = (framing.height * h) / 1000;
  const x = w * (shot.flip ? 1 - framing.x : framing.x);
  const shadow =
    framing.feet < 1
      ? `<ellipse cx="${n(x)}" cy="${n(h * framing.feet)}" rx="${n(scale * 260)}" ry="${n(scale * 26)}" fill="${p.shade}" opacity=".6"/>`
      : '';
  const body = shot.subject === 'fox' ? FOX(p) : KNIGHT(p);
  return `${shadow}<g transform="translate(${n(x)} ${n(h * framing.feet)}) scale(${shot.flip ? '-' : ''}${scale.toFixed(3)} ${scale.toFixed(3)})">${body}</g>`;
}

function foreground(shot: DemoShot, w: number, h: number, p: Palette, random: () => number): string {
  const unit = Math.min(w, h);
  const bokeh = repeat(shot.framing === 'full' ? 10 : 16, () => {
    // Keep the middle, where the face is, clear.
    const side = random() > 0.5 ? random() * 0.3 : 0.7 + random() * 0.3;
    return `<circle cx="${n(w * side)}" cy="${n(random() * h)}" r="${n(unit * (0.015 + random() * 0.05))}" fill="${random() > 0.5 ? p.accent : p.light}" opacity="${n(0.1 + random() * 0.25)}"/>`;
  });
  if (shot.subject === 'knight') return bokeh;
  const petals = repeat(18, () => {
    const s = unit * (0.008 + random() * 0.014);
    return `<path transform="translate(${n(random() * w)} ${n(random() * h)}) rotate(${n(random() * 360)}) scale(${s.toFixed(2)})" d="M0 0C.6 -.8 1.6 -.6 2 0C1.6 .6 .6 .8 0 0z" fill="#ffc7d6" opacity="${n(0.5 + random() * 0.5)}"/>`;
  });
  return bokeh + petals;
}

/** The SVG behind a seeded sample photo, or null for any other photo. */
export function demoArtSvg(photoId: string): DemoArt | null {
  const shot = DEMO_SHOTS.get(photoId);
  if (!shot) return null;
  const { width, height } = demoShotSize(shot);
  const [w, h] = shot.landscape ? [1800, 1200] : [1200, 1800];
  const p = PALETTES[shot.palette];
  const random = randomFrom(Number(photoId.slice(-6)) * 7919);
  const stop = (offset: number, color: string, opacity = 1) =>
    `<stop offset="${offset}" stop-color="${color}"${opacity < 1 ? ` stop-opacity="${opacity}"` : ''}/>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${width}" height="${height}"><defs>` +
    `<linearGradient id="sky" x2="0" y2="1">${stop(0, p.sky[0])}${stop(0.4, p.sky[1])}${stop(0.7, p.sky[2])}${stop(0.86, p.sky[3])}</linearGradient>` +
    `<linearGradient id="ground" x2="0" y2="1">${stop(0, p.sky[1])}${stop(1, p.shade)}</linearGradient>` +
    `<linearGradient id="body" x2="1" y2="1">${stop(0, p.sky[2])}${stop(0.45, p.sky[1])}${stop(1, p.shade)}</linearGradient>` +
    `<linearGradient id="lantern" x2="0" y2="1">${stop(0, p.accent)}${stop(0.55, p.light)}${stop(1, p.accent)}</linearGradient>` +
    `<radialGradient id="halo">${stop(0, p.light, 0.6)}${stop(0.5, p.accent, 0.18)}${stop(1, p.accent, 0)}</radialGradient>` +
    `<radialGradient id="vignette" r=".78">${stop(0.55, '#000', 0)}${stop(1, '#000', 0.5)}</radialGradient></defs>` +
    `<rect width="${w}" height="${h}" fill="url(#sky)"/>` +
    backdrop(shot, w, h, p, random) +
    figure(shot, w, h, p) +
    foreground(shot, w, h, p, random) +
    `<rect width="${w}" height="${h}" fill="url(#vignette)"/>` +
    `<text x="${w - 40}" y="${h - 40}" text-anchor="end" font-family="system-ui,sans-serif" font-size="26" letter-spacing="4" fill="#fff" opacity=".6">DEMO PHOTO</text></svg>`;
  return { svg, width, height };
}

export const svgDataUri = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

/** The full-size JPEG. Without a canvas (unit tests) the SVG itself stands in. */
export async function renderDemoArtJpeg(art: DemoArt): Promise<Blob> {
  if (typeof document === 'undefined') return new Blob([art.svg], { type: 'image/svg+xml' });
  const image = new Image();
  image.src = svgDataUri(art.svg);
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = art.width;
  canvas.height = art.height;
  canvas.getContext('2d')?.drawImage(image, 0, 0, art.width, art.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not draw this demo photo.'))), 'image/jpeg', 0.92)
  );
}
