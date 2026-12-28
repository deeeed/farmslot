// Offline shell cache for the browser-hosted Command Center. vite.config.ts writes it to dist/sw.js
// with the build's version, so every deploy installs a new worker that drops the older caches.
//
// Only two kinds of request are answered here: opening the app itself, and the fingerprinted files
// under assets/. Everything else, such as /ws, /api/*, sign-in, drops and granted media, gets no
// respondWith and goes to the network as if no worker existed.
const VERSION = '__SHELL_VERSION__';
const PREFIX = 'farmslot-shell:';
const scope = new URL(self.registration.scope);
const CACHE = `${PREFIX}${scope.pathname}:${VERSION}`;
const SHELL_URL = scope.href;
const SHELL_PATHS = new Set([scope.pathname, `${scope.pathname}index.html`]);
const ASSETS_PATH = `${scope.pathname}assets/`;

const contentType = (response) => response.headers.get('content-type') ?? '';
/** A complete, direct answer from this origin; a proxy's sign-in redirect or error page is not. */
const cacheable = (response) =>
  response.status === 200 && response.type === 'basic' && !response.redirected;
const isDocument = (response) => cacheable(response) && contentType(response).includes('text/html');
const isAsset = (response) => cacheable(response) && !contentType(response).includes('text/html');

async function store(key, response) {
  try {
    await (await caches.open(CACHE)).put(key, response);
  } catch (error) {
    // A full or blocked cache costs only speed: the page already has the network response.
    console.warn('[shell-worker] could not cache', key, error);
  }
}

/**
 * Caches the app's page and the files it names, all or nothing. A failure fails the installation, so
 * the worker and cache of the previous build stay in place until a later visit installs this one.
 */
async function precache() {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(SHELL_URL, { cache: 'no-cache' });
    if (!isDocument(response)) throw new Error(`the app's page answered ${response.status}`);
    const html = await response.clone().text();
    const named = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)]
      .map(([, value]) => new URL(value, SHELL_URL))
      .filter((url) => url.origin === scope.origin && url.pathname.startsWith(ASSETS_PATH));
    await Promise.all(
      named.map(async (url) => {
        const asset = await fetch(url.href);
        if (!isAsset(asset)) throw new Error(`${url.pathname} answered ${asset.status}`);
        await cache.put(url.href, asset);
      }),
    );
    await cache.put(SHELL_URL, response);
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const own = `${PREFIX}${scope.pathname}:`;
      const names = await caches.keys();
      await Promise.all(
        names.filter((name) => name.startsWith(own) && name !== CACHE).map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

async function openShell(event) {
  try {
    const response = await fetch(event.request);
    // Kept under one address: the opened URL can carry a one-time grant.
    if (isDocument(response)) event.waitUntil(store(SHELL_URL, response.clone()));
    return response;
  } catch (error) {
    const held = await caches.match(SHELL_URL, { cacheName: CACHE });
    if (held) return held;
    throw error;
  }
}

async function openAsset(event) {
  const { url } = event.request;
  const held = await caches.match(url, { cacheName: CACHE });
  if (held) return held;
  const response = await fetch(event.request);
  if (isAsset(response)) event.waitUntil(store(url, response.clone()));
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== scope.origin) return;
  if (request.mode === 'navigate') {
    if (SHELL_PATHS.has(url.pathname)) event.respondWith(openShell(event));
    return;
  }
  // A query marks something other than a plain build file, such as a granted read.
  if (url.pathname.startsWith(ASSETS_PATH) && !url.search) event.respondWith(openAsset(event));
});
