/** @type {import('tailwindcss').Config} */
import plugin from 'tailwindcss/plugin';
import colors from 'tailwindcss/colors';

// Sky Hours theme tokens live in src/index.css as RGB channel triplets, one set
// per [data-theme], so every Tailwind opacity modifier (bg-surface/80,
// border-brand/40, ...) keeps working and switching themes is a single
// attribute change on <html>.
const tm = (name) => `rgb(var(--tm-${name}) / <alpha-value>)`;
// Hairlines carry their own per-theme alpha (dawn's border-subtle is 28% ink).
const tmLine = `rgb(var(--tm-line) / calc(<alpha-value> * var(--tm-line-alpha)))`;

// ---------------------------------------------------------------------------
// Semantic hue scales (accent / success / danger / warning / info / flame).
// Each shade resolves to --scale-{name}-{shade}, generated below. Dark skies use
// the source palette as-is; Morning Haze remaps the shades so "light text on a
// dark card" shades (50-400) become dark text and "deep tint" shades (800-950)
// become pale tints, while 500-700 solid fills keep white text readable.
// ---------------------------------------------------------------------------
const SHADES = ['50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950'];
const LIGHT_FLIP = {
  50: '900',
  100: '800',
  200: '800',
  300: '700',
  400: '700',
  500: '600',
  600: '600',
  700: '700',
  800: '200',
  900: '100',
  950: '50',
};

const vermilion = {
  50: '#FFF1EF',
  100: '#FFE0DC',
  200: '#FFC4BD',
  300: '#FF9A8F',
  400: '#F5766A',
  500: '#E8554A',
  600: '#D6453A',
  700: '#B3362D',
  800: '#8F2D27',
  900: '#742824',
  950: '#3F110F',
};
const hazeBlue = {
  50: '#EEF5FC',
  100: '#D9E8F8',
  200: '#B8D4F1',
  300: '#8AB8E6',
  400: '#5A9BDD',
  500: '#3B8BD9',
  600: '#1E67B8',
  700: '#175296',
  800: '#1B5799',
  900: '#1A4876',
  950: '#122E4C',
};

/** Source palette per scale, per theme. `light: true` applies LIGHT_FLIP. */
const SCALES = {
  accent: {
    dawn: { palette: colors.indigo },
    midnight: { palette: colors.blue },
    sunset: { palette: vermilion },
    morning: { palette: hazeBlue, light: true },
  },
  success: { dark: colors.emerald },
  danger: { dark: colors.red },
  warning: { dark: colors.amber },
  info: { dark: colors.sky },
  flame: { dark: colors.orange },
};

const channels = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
};

const scaleVars = (name, palette, light) =>
  Object.fromEntries(
    SHADES.map((shade) => [
      `--scale-${name}-${shade}`,
      channels(palette[light ? LIGHT_FLIP[shade] : shade]),
    ])
  );

function buildScaleBase() {
  const byTheme = { dawn: {}, midnight: {}, sunset: {}, morning: {} };
  for (const [name, spec] of Object.entries(SCALES)) {
    for (const theme of Object.keys(byTheme)) {
      const entry = spec[theme] ?? { palette: spec.dark, light: theme === 'morning' };
      Object.assign(byTheme[theme], scaleVars(name, entry.palette, entry.light));
    }
  }
  return {
    // dawn is the default sky: it also covers a missing / unknown data-theme.
    ':root, [data-theme="dawn"]': byTheme.dawn,
    '[data-theme="midnight"]': byTheme.midnight,
    '[data-theme="sunset"]': byTheme.sunset,
    '[data-theme="morning"]': byTheme.morning,
  };
}

const scaleColors = (name, extra = {}) => ({
  ...Object.fromEntries(
    SHADES.map((shade) => [shade, `rgb(var(--scale-${name}-${shade}) / <alpha-value>)`])
  ),
  ...extra,
});

export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      // Calm type: nothing in the UI renders heavier than 600.
      fontWeight: {
        bold: '600',
        extrabold: '600',
        black: '600',
      },
      colors: {
        // Canvas (the sky itself) and recessed tracks / inputs
        canvas: tm('canvas'),
        recess: tm('recess'),
        // Solid functional surfaces: L1 cards, L2 raised controls, L3 dialogs
        surface: tm('surface'),
        raised: tm('raised'),
        overlay: tm('overlay'),
        scrim: tm('scrim'),
        line: tmLine,
        'line-strong': tm('line-strong'),
        ink: {
          DEFAULT: tm('ink'),
          soft: tm('ink-soft'),
          muted: tm('ink-muted'),
          dim: tm('ink-dim'),
        },
        // Single brand accent per sky
        brand: {
          DEFAULT: tm('brand'),
          hover: tm('brand-hover'),
          highlight: tm('brand-highlight'),
        },
        // Text that sits on a solid brand / status fill (always white) and on
        // a gold / amber fill (always near-black).
        'on-brand': tm('on-brand'),
        'on-gold': tm('on-gold'),
        idle: tm('idle'),
        // Locked semantic signals, tuned per sky for legibility
        money: tm('money'),
        gold: tm('gold'),
        // Gold for text: darkened on Morning Haze so it clears 4.5:1 on white.
        'gold-ink': tm('gold-ink'),
        // Initial-letter avatar fallback: soft accent disc with strong accent ink.
        'accent-soft': tm('accent-soft'),
        'accent-strong': tm('accent-strong'),
        // Semantic disabled state (see .tm-disabled in index.css).
        'disabled-bg': tm('disabled-bg'),
        'disabled-line': tm('disabled-line'),
        'disabled-ink': tm('disabled-ink'),
        // Leaderboard podium medal pills, tuned per sky for >= 4.5:1 labels.
        medal: {
          'gold-bg': tm('medal-gold-bg'),
          'gold-ink': tm('medal-gold-ink'),
          'silver-bg': tm('medal-silver-bg'),
          'silver-ink': tm('medal-silver-ink'),
          'bronze-bg': tm('medal-bronze-bg'),
          'bronze-ink': tm('medal-bronze-ink'),
        },
        accent: scaleColors('accent'),
        success: scaleColors('success', { DEFAULT: tm('money') }),
        danger: scaleColors('danger', { DEFAULT: tm('danger') }),
        warning: scaleColors('warning', { DEFAULT: tm('warning') }),
        info: scaleColors('info'),
        flame: scaleColors('flame'),
      },
      // `transition` animates what the UI changes on hover / press. Tailwind's own
      // list also has box-shadow, filter and backdrop-filter, which repaint.
      transitionProperty: {
        DEFAULT:
          'color, background-color, border-color, text-decoration-color, fill, stroke, opacity, transform',
      },
      // One layer each, so a shadow stays cheap to paint.
      boxShadow: {
        md: '0 3px 8px -2px rgb(0 0 0 / 0.12)',
        lg: '0 8px 16px -6px rgb(0 0 0 / 0.16)',
        xl: '0 12px 24px -8px rgb(0 0 0 / 0.2)',
        '2xl': '0 16px 32px -12px rgb(0 0 0 / 0.3)',
      },
      borderColor: {
        DEFAULT: tmLine,
      },
      ringColor: {
        DEFAULT: tm('brand'),
      },
    },
  },
  plugins: [
    plugin(({ addBase }) => {
      addBase(buildScaleBase());
    }),
  ],
};
