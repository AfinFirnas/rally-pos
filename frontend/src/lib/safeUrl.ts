/**
 * `raw` when it is an absolute http(s) URL, else null. Use it before a URL that
 * came from somewhere else becomes a link or a navigation: a `javascript:` or
 * `data:` address would run code with this user's session.
 */
export function httpUrlOrNull(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
