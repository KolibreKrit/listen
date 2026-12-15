// Keeps the page itself working with no connection. Always asks the network first, so a new
// version shows up as soon as it's online; falls back to the last copy it saw.
// Songs and pictures are cached by the page (js/offline.js), not here.
const SHELL = 'listen-shell-v1';
const FILES = ['./', 'index.html', 'style.css', 'config.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png',
  'js/app.js', 'js/store.js', 'js/drive.js', 'js/demo.js', 'js/sync.js', 'js/player.js', 'js/log.js', 'js/offline.js', 'js/icons.js', 'js/version.js', 'js/library.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.searchParams.has('check')) return;
  event.respondWith((async () => {
    const cache = await caches.open(SHELL);
    try {
      const fresh = await fetch(request, { cache: 'no-cache' });
      if (fresh.ok) cache.put(request, fresh.clone());
      return fresh;
    } catch {
      return (await cache.match(request, { ignoreSearch: true })) || (request.mode === 'navigate' && (await cache.match('index.html'))) || Response.error();
    }
  })());
});
