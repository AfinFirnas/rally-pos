/* eslint-disable no-restricted-globals */
const CACHE_NAME = 'rallypos-shell-v1';
const APP_SHELL_URLS = ['/', '/index.html', '/manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_URLS).catch(() => undefined))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((key) => key !== CACHE_NAME).map((obsoleteKey) => caches.delete(obsoleteKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function shouldBypassCache(url) {
  return url.origin !== self.location.origin || url.pathname.startsWith('/api/');
}

function cacheIfValid(request, response, requireBasic = false) {
  if (!response || !response.ok) return;
  if (requireBasic && response.type !== 'basic') return;
  const copy = response.clone();
  caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
}

async function handleNavigateRequest(request) {
  try {
    const response = await fetch(request);
    cacheIfValid(request, response);
    return response;
  } catch {
    return (
      (await caches.match(request)) ||
      (await caches.match('/index.html')) ||
      (await caches.match('/'))
    );
  }
}

async function handleStaticAssetRequest(request) {
  const cachedResponse = await caches.match(request);
  const networkFetch = fetch(request)
    .then((networkResponse) => {
      cacheIfValid(request, networkResponse, true);
      return networkResponse;
    })
    .catch(() => cachedResponse);

  return cachedResponse || networkFetch;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (shouldBypassCache(url)) return;

  event.respondWith(
    request.mode === 'navigate'
      ? handleNavigateRequest(request)
      : handleStaticAssetRequest(request)
  );
});