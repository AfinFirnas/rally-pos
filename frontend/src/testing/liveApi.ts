// Import this FIRST in a test file: the app then talks to a (fake) backend
// instead of running in Demo Mode. The address is read once, on import.
export const LIVE_API_URL = 'https://api.test';

(globalThis as { __viteEnv?: Record<string, string> }).__viteEnv = { VITE_API_BASE_URL: LIVE_API_URL };

export interface ApiCall {
  method: string;
  path: string;
  /** JSON already parsed; a form (file upload) as it was sent. */
  body: unknown;
  authorization: string | null;
  contentType: string | null;
}

/** Answers every request with `reply` and records it. */
export function fakeBackend(reply: (call: ApiCall) => { status?: number; body: unknown }): ApiCall[] {
  const calls: ApiCall[] = [];
  globalThis.fetch = async (input, init) => {
    const call: ApiCall = {
      method: init?.method ?? 'GET',
      path: String(input).replace(LIVE_API_URL, ''),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body ?? null),
      authorization: new Headers(init?.headers).get('Authorization'),
      contentType: new Headers(init?.headers).get('Content-Type'),
    };
    calls.push(call);
    const { status = 200, body } = reply(call);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return calls;
}
