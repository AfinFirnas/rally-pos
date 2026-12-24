/**
 * The Content-Security-Policy of the built app: `npm run build` writes it into
 * index.html (vite.config.ts). Even if somebody managed to put markup into a
 * name or a description, the browser would run no script from it and send
 * nothing to a server that is not listed here.
 *
 * `frame-ancestors` only works as an HTTP header, so the web server has to
 * send that one (see "Production checklist" in backend/README.md).
 */

export interface PolicyInput {
  /** VITE_API_BASE_URL; blank when the API shares the app's address or in Demo Mode. */
  apiBaseUrl: string;
  /** 'sha256-…' of each inline script in index.html. */
  inlineScriptHashes: readonly string[];
}

/** Presigned photo uploads and downloads (STORAGE_BACKEND=r2). */
const R2 = 'https://*.r2.cloudflarestorage.com';

function apiOrigin(apiBaseUrl: string): string[] {
  const raw = apiBaseUrl.trim();
  if (!raw) return [];
  const { origin, protocol } = new URL(raw);
  if (protocol !== 'https:' && protocol !== 'http:') throw new Error(`VITE_API_BASE_URL is not a web address: ${raw}`);
  return [origin];
}

export function contentSecurityPolicy({ apiBaseUrl, inlineScriptHashes }: PolicyInput): string {
  const api = apiOrigin(apiBaseUrl);
  const directives: Record<string, readonly string[]> = {
    'default-src': ["'self'"],
    // 'wasm-unsafe-eval' lets the photo encoders start; it does not allow eval().
    'script-src': ["'self'", "'wasm-unsafe-eval'", ...inlineScriptHashes.map((hash) => `'${hash}'`)],
    // Inline styles carry the Sky Hours themes, charts and animations.
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    'font-src': ["'self'", 'https://fonts.gstatic.com'],
    // https: for the QRIS image a cashier may link to.
    'img-src': ["'self'", 'data:', 'blob:', 'https:', ...api],
    'connect-src': ["'self'", 'blob:', 'data:', ...api, R2],
    'worker-src': ["'self'", 'blob:'],
    'media-src': ["'self'", 'blob:', 'data:'],
    'manifest-src': ["'self'"],
    'object-src': ["'none'"],
    'frame-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
  };
  return Object.entries(directives)
    .map(([name, sources]) => [name, ...sources].join(' '))
    .join('; ');
}
