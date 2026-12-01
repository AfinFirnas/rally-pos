/** @type {import('tailwindcss').Config} */

// Tokyo Midnight tokens live in src/index.css as RGB channel triplets so every
// Tailwind opacity modifier (bg-surface/80, border-brand/40, ...) keeps working.
const tm = (name) => `rgb(var(--tm-${name}) / <alpha-value>)`;

export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  darkMode: 'class',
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
        // 70% canvas
        canvas: tm('canvas'),
        recess: tm('recess'),
        // 20% elevated surfaces & neutral chrome
        surface: tm('surface'),
        raised: tm('raised'),
        overlay: tm('overlay'),
        line: tm('line'),
        'line-strong': tm('line-strong'),
        ink: {
          DEFAULT: tm('ink'),
          muted: tm('ink-muted'),
          dim: tm('ink-dim'),
        },
        // 10% single brand accent + locked semantic signals
        brand: {
          DEFAULT: tm('brand'),
          hover: tm('brand-hover'),
        },
        money: tm('money'),
        gold: tm('gold'),
        danger: tm('danger'),
        idle: tm('idle'),
        // Legacy slate classes inherit the Tokyo Midnight surfaces.
        slate: {
          700: tm('line-strong'),
          800: tm('raised'),
          900: tm('surface'),
          950: tm('canvas'),
        },
      },
      borderColor: {
        DEFAULT: tm('line'),
        slate: {
          800: tm('line'),
        },
      },
      textColor: {
        // "White" text is the Tokyo Midnight off-white everywhere.
        white: tm('ink'),
      },
      ringColor: {
        DEFAULT: tm('brand'),
      },
    },
  },
  plugins: [],
};
