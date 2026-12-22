// The service worker (plan §5.3): caches the app shell so the app opens instantly and offline.
// It never caches /v1/* (API and sync) or anything else not in the build. The version and file
// list below are filled in by vite.config.ts.
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `stickeez-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('stickeez-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (!FILES.includes(path)) return; // API, sync, setup page: straight to the network
  // Network first for the page (so updates arrive), cache first for hashed assets.
  if (path === '/') {
    event.respondWith(fetch(event.request).catch(() => caches.match('/')));
  } else {
    event.respondWith(caches.match(path).then((hit) => hit ?? fetch(event.request)));
  }
});
