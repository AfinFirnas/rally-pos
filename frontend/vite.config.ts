import { createHash } from 'node:crypto';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { contentSecurityPolicy } from './src/lib/contentSecurityPolicy';

/** Puts the Content-Security-Policy into the built index.html (the dev server needs inline scripts). */
function cspPlugin(apiBaseUrl: string): Plugin {
  return {
    name: 'rallypos-csp',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        // Browsers hash inline scripts with \n line ends, whatever this checkout uses.
        const page = html.replace(/\r\n/g, '\n');
        const inlineScriptHashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
          ([, code]) => `sha256-${createHash('sha256').update(code).digest('base64')}`
        );
        const content = contentSecurityPolicy({ apiBaseUrl, inlineScriptHashes });
        // First in <head>: it only covers what comes after it.
        return page.replace(
          /<head>/,
          `<head>\n    <meta http-equiv="Content-Security-Policy" content="${content}" />\n` +
            '    <meta name="referrer" content="strict-origin-when-cross-origin" />'
        );
      },
    },
  };
}

/**
 * Pages are split by React.lazy (src/App.tsx, EventHubPage.tsx). This only names
 * what they share. The photo encoders are left out on purpose: they must stay in
 * files that nothing but a photo upload loads.
 */
const SHARED_CHUNKS: Record<string, RegExp> = {
  // One file; otherwise every icon that two pages share is its own request.
  icons: /\/node_modules\/lucide-react\//,
  'qr-reader': /\/node_modules\/html5-qrcode\//,
  zip: /\/node_modules\/fflate\//,
};

export default defineConfig(({ mode }) => ({
  plugins: [react(), cspPlugin(loadEnv(mode, process.cwd(), 'VITE_').VITE_API_BASE_URL ?? '')],
  // Localhost only: a dev server serves your source and can run local tools, so
  // it must not be reachable from event Wi-Fi. `npm run dev:lan` opts in to
  // testing from a phone on a network you trust.
  server: {
    port: 3000,
  },
  preview: {
    // The same headers the production web server should send.
    headers: {
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=(), usb=()',
    },
  },
  // The photo encoders load their .wasm next to themselves, which pre-bundling breaks.
  optimizeDeps: {
    exclude: ['@jsquash/jpeg', '@jsquash/webp'],
  },
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: (id) =>
          Object.entries(SHARED_CHUNKS).find(([, pattern]) => pattern.test(id.replace(/\\/g, '/')))?.[0],
      },
    },
  },
}));
