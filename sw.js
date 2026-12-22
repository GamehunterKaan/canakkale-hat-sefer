// Service worker — offline caching for app shell, JSON data, tiles.
// Bump VERSION to invalidate the shell and data caches on the next activate.
// The tile cache is deliberately NOT tied to VERSION (see TILE_CACHE).

const VERSION     = 'v9';
const SHELL_CACHE = `bm-shell-${VERSION}`;
const DATA_CACHE  = `bm-data-${VERSION}`;
const TILE_CACHE  = 'bm-tiles-v8';  // fixed name: a VERSION bump must not delete the user's saved tiles
const TILE_MAX    = 3000;  // browsing cache; an older, larger saved map shrinks to this gradually
const TILE_TRIM_EVERY = 50;   // check the cache size once per this many stored tiles
const TILE_TRIM_BATCH = 200;  // …and delete at most this many per check
const SHELL_KEY   = './index.html';  // every navigation (?stop=…, ?trip=…) shares this entry
const SHELL_ASSETS = [
  './',
  './index.html',
  './ui.js',            // app code now lives outside index.html — must be precached
  './core.js',          // …or the app is blank offline
  './site.webmanifest',
  './icons/web-app-manifest-192x192.png',
  './icons/web-app-manifest-512x512.png',
  './icons/favicon-96x96.png',
  './icons/favicon.svg',
  './icons/apple-touch-icon.png',
  './fonts/archivo-latin.woff2',      // self-hosted UI font (no third-party request)
  './fonts/archivo-latin-ext.woff2',  // Turkish letters (ş ğ İ) live in this subset
  './vendor/leaflet/leaflet.css',      // Leaflet 1.9.4, self-hosted
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/images/layers.png',
  './vendor/leaflet/images/layers-2x.png',
  './vendor/leaflet/images/marker-icon.png',
  './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(SHELL_CACHE)
      .then(c => Promise.all(SHELL_ASSETS.map(u =>
        c.add(u).catch(() => {})   // tolerate one-off CDN hiccup; don't fail install
      )))
      // Don't auto skipWaiting — wait for the page to ask via SKIP_WAITING so
      // the in-page "Update available" toast can prompt the user instead of
      // swapping the SW out from under them mid-interaction.
  );
});

self.addEventListener('message', e => {
  if (e.data?.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', e => {
  const keep = new Set([SHELL_CACHE, DATA_CACHE, TILE_CACHE]);
  e.waitUntil(
    caches.keys()
      .then(names => Promise.all(names.map(n => keep.has(n) ? null : caches.delete(n))))
      .then(() => clients.claim())
  );
});

// ── Fetch handler: routes by URL pattern ────────────────────────────────────
async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  const networkPromise = fetch(req).then(resp => {
    if (resp.ok) cache.put(req, resp.clone());
    return resp;
  });
  if (!cached) return networkPromise;   // offline with nothing cached → rejects like any failed fetch
  networkPromise.catch(() => {});       // background refresh; its failure is irrelevant here
  return cached;
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;
  const resp = await fetch(req);
  if (resp.ok) cache.put(req, resp.clone());
  return resp;
}

// Tiles are stored under the plain host whatever host the page asked for. Tiles
// saved earlier under a./b./c. are still found (and age out first, being oldest).
async function cacheFirstTile(req) {
  const cache = await caches.open(TILE_CACHE);
  const { pathname } = new URL(req.url);
  const key = 'https://tile.openstreetmap.org' + pathname;
  const opts = { ignoreVary: true };
  let cached = await cache.match(key, opts);
  for (const s of ['a', 'b', 'c']) {
    if (cached) break;
    cached = await cache.match(`https://${s}.tile.openstreetmap.org${pathname}`, opts);
  }
  if (cached) return cached;
  const resp = await fetch(req);
  if (resp.ok) {  // CORS tile responses (the tile layer sets crossOrigin) are ok; opaque ones are not stored
    cache.put(key, resp.clone()).then(() => trimTiles(cache));
  }
  return resp;
}

// FIFO trim, run only every TILE_TRIM_EVERY stored tiles (cache.keys() is slow
// with thousands of entries) and in bounded batches, so a lowered TILE_MAX
// shrinks an existing saved map gradually instead of in one long stall.
let tilesStored = 0, trimming = false;
async function trimTiles(cache) {
  if (tilesStored++ % TILE_TRIM_EVERY || trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    const excess = Math.min(keys.length - TILE_MAX, TILE_TRIM_BATCH);
    for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
  } finally {
    trimming = false;
  }
}

async function networkFirstShell(req, key = req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    // cache: 'no-cache' revalidates with the server instead of taking the
    // browser's HTTP-cached copy (GitHub Pages sends max-age=600), so a deploy
    // reaches the page on its next load rather than up to ten minutes later.
    // A navigation request can't be cloned with options, hence the plain URL.
    const resp = await fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' });
    if (resp.ok) cache.put(key, resp.clone());
    return resp;
  } catch {
    const cached = await cache.match(key) || await cache.match(SHELL_KEY) || await cache.match('./');
    if (cached) return cached;
    throw new Error('offline and no cached shell');
  }
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;

  // Same-origin HTML / navigation → network-first, fall back to cached shell
  if (sameOrigin && (req.mode === 'navigate' || req.destination === 'document' || url.pathname.endsWith('.html') || url.pathname === '/' )) {
    // Only the app page itself shares the one SHELL_KEY entry; any other
    // navigation (e.g. opening /core.js or an image in a tab) keeps its own URL.
    const isApp = url.pathname === '/' || url.pathname === '/index.html';
    event.respondWith(networkFirstShell(req, isApp ? SHELL_KEY : req));
    return;
  }

  // Same-origin JSON data → stale-while-revalidate. A cache-busting query
  // (?_=…, used by the app's background freshness check / manual refresh) is
  // passed straight to the network and NOT cached, so those one-off URLs don't
  // pile up in DATA_CACHE. The app falls back to the plain (cached) URL offline.
  if (sameOrigin && url.pathname.startsWith('/data/') && url.pathname.endsWith('.json')) {
    if (url.search) return; // network passthrough, no cache
    event.respondWith(staleWhileRevalidate(req, DATA_CACHE));
    return;
  }

  // Same-origin app code → network-first, exactly like index.html above.
  //
  // This MUST NOT fall through to the cache-first branch below. index.html is
  // network-first, so a cache-first ui.js/core.js would let a fresh page load
  // against indefinitely-stale JS — and JS that queries element IDs the new
  // markup no longer has is a broken app, not a degraded one. While the app was
  // a single file, HTML and JS were versioned atomically and this couldn't
  // happen; splitting them introduced the skew, so the two must stay in lockstep.
  //
  // staleWhileRevalidate is the tempting alternative but is wrong here: it can
  // serve fresh HTML with stale JS *within a single load*. Correctness beats the
  // extra round-trip. Offline still works — networkFirstShell falls back to cache.
  if (sameOrigin && url.pathname.endsWith('.js') && !url.pathname.endsWith('/sw.js')) {
    event.respondWith(networkFirstShell(req));
    return;
  }

  // Same-origin shell assets (icons, manifest, etc.) → cache-first
  if (sameOrigin) {
    event.respondWith(cacheFirst(req, SHELL_CACHE));
    return;
  }

  // OSM tiles → cache-first with FIFO cap
  if (url.hostname === 'tile.openstreetmap.org' || url.hostname.endsWith('.tile.openstreetmap.org')) {
    event.respondWith(cacheFirstTile(req));
    return;
  }

  // Everything else (live bus positions, geocoder, walking routes) → passthrough (no cache)
});
