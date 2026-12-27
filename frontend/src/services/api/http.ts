// ============================================================================
// HTTP to the RallyPOS backend, with automatic Demo Mode fallback.
//
// Every API call goes through requestWithFallback(): with no backend
// configured, or when it is unreachable, the call runs its local fallback
// against the Demo Mode store instead (see localStore.ts).
// ============================================================================

import { OUT_OF_STOCK_CODE, type OutOfStockInfo } from '../../features/sales/itemStock';
import { isServerSetupMessage, toUserFacingMessage } from '../../lib/userFacingError';
import { getAuthToken } from './authStorage';

const RAW_API_BASE_URL = (import.meta.env?.VITE_API_BASE_URL as string | undefined) ?? '';
export const API_BASE_URL = RAW_API_BASE_URL.trim().replace(/\/+$/, '');
export const isRemoteApiConfigured = Boolean(API_BASE_URL);

/** The API names its own files by path ("/api/..."); other links are complete. */
export const absoluteApiUrl = (url: string): string => (url.startsWith('/') ? `${API_BASE_URL}${url}` : url);

export const OFFLINE_MESSAGE = 'No connection to RallyPOS. Check your internet and try again.';

/**
 * For calls that must not reach Demo Mode when the connection drops: someone
 * signed in to the real backend would believe their upload was saved.
 */
export function refuseDemoInLiveSession(): void {
  const token = getAuthToken();
  if (isRemoteApiConfigured && token !== null && !token.startsWith('local-jwt-')) {
    throw new ApiHttpError(OFFLINE_MESSAGE, 503);
  }
}

export class ApiHttpError extends Error {
  public readonly status: number;

  /** Phase 13: set on a 409 out-of-stock checkout (which item, how many left). */
  public readonly stock?: OutOfStockInfo;

  /** Phase 21: a name the app can act on, e.g. EMAIL_NOT_VERIFIED. */
  public readonly code?: string;

  /** The whole answer, for the fields that come with a `code`. */
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    extra: { stock?: OutOfStockInfo; code?: string; details?: Record<string, unknown> } = {}
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    if (extra.stock) this.stock = extra.stock;
    if (extra.code) this.code = extra.code;
    if (extra.details) this.details = extra.details;
  }
}

/** Phase 13: the sale was rejected because an item is sold out / short. */
export function isOutOfStockError(err: unknown): err is ApiHttpError & { stock: OutOfStockInfo } {
  return err instanceof ApiHttpError && err.status === 409 && err.stock?.code === OUT_OF_STOCK_CODE;
}

let fallbackActive = !isRemoteApiConfigured;
let warnedUnreachableOnce = false;

/** True while calls are answered by Demo Mode (no backend, or it is unreachable). */
export function isFallbackActive(): boolean {
  return fallbackActive;
}

function isNetworkFailure(err: unknown): boolean {
  if (err instanceof ApiHttpError) return false;
  if (err instanceof TypeError) return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error) {
    return /failed to fetch|networkerror|load failed|econnrefused|fetch failed|network request failed/i.test(
      err.message
    );
  }
  return false;
}

export async function requestWithFallback<T>(
  path: string,
  options: RequestInit,
  fallbackFn: () => T | Promise<T>
): Promise<T> {
  if (!API_BASE_URL) {
    fallbackActive = true;
    return fallbackFn();
  }

  const token = getAuthToken();
  const headers: Record<string, string> = {
    // The browser names the type of a form itself, with the boundary it chose.
    ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      headers,
    });
  } catch (err) {
    // A caller-cancelled request (AbortController) is not an outage: never
    // fall back to Demo Mode for it.
    if (options.signal?.aborted) throw err;
    if (isNetworkFailure(err)) {
      fallbackActive = true;
      if (!warnedUnreachableOnce) {
        warnedUnreachableOnce = true;
        console.warn(
          `[RallyPOS apiClient] Backend at ${API_BASE_URL} is unreachable. Falling back to standalone local state.`
        );
      }
      return fallbackFn();
    }
    throw err;
  }

  fallbackActive = false;

  if (!response.ok) {
    throw await toApiHttpError(path, response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export async function toApiHttpError(path: string, response: Response): Promise<ApiHttpError> {
  let message = `Request failed (${response.status})`;
  const extra: { stock?: OutOfStockInfo; code?: string; details?: Record<string, unknown> } = {};
  try {
    const body = (await response.json()) as {
      error?: string;
      message?: string;
      code?: string;
      stock?: OutOfStockInfo;
    };
    message = body.error || body.message || message;
    if (body.stock?.code === OUT_OF_STOCK_CODE) extra.stock = body.stock;
    if (typeof body.code === 'string') {
      extra.code = body.code;
      extra.details = body;
    }
  } catch {
    // Response body wasn't JSON
  }
  if (isServerSetupMessage(message)) {
    // e.g. "apply sql/migrations/004_....sql": for operators, not attendees.
    console.warn(`[RallyPOS apiClient] ${path} -> ${response.status}: ${message}`);
    message = toUserFacingMessage(message);
  }
  return new ApiHttpError(message, response.status, extra);
}
