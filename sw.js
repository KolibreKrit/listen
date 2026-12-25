// Keeps the page itself working fast and offline using atomic, versioned shell caches so repeat
// visits start immediately without ever mixing files from two releases.
// Songs and pictures are cached separately by the page (js/offline.js) and never touched here.
const PREFIX = 'listen-shell-v';
const LEGACY = 'listen-shell-v1';
const READY = './__shell-ready';
const FILES = [
  'index.html', 'style.css', 'config.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-180.png', 'icons/icon-192.png',
  'js/app.js', 'js/store.js', 'js/drive.js', 'js/demo.js', 'js/sync.js',
  'js/player.js', 'js/queue.js', 'js/gestures.js', 'js/motion.js', 'js/log.js', 'js/offline.js', 'js/icons.js', 'js/version.js', 'js/library.js',
];

const versionOf = (name) => {
  if (!name.startsWith(PREFIX) || name === LEGACY) return 0;
  const n = Number(name.slice(PREFIX.length));
  return Number.isInteger(n) && n > 1 ? n : 0;
};

let activeName = null;
let activeCache = null;
let staging = null;
const clientCaches = new Map(); // clientId → cache name (keeps concurrent tabs atomic)

async function latestComplete() {
  const names = (await caches.keys()).filter((n) => versionOf(n) > 0).sort((a, b) => versionOf(b) - versionOf(a));
  for (const name of names) {
    const cache = await caches.open(name);
    if (await cache.match(READY)) return name;
  }
  return null;
}

async function openShell(name) {
  if (!name) return null;
  if (name === activeName && activeCache) return activeCache;
  const cache = await caches.open(name);
  if (name === activeName) activeCache = cache;
  return cache;
}

async function pruneShells(keep) {
  const inUse = new Set([keep].filter(Boolean));
  try {
    const live = new Set((await self.clients.matchAll({ type: 'window' })).map((c) => c.id));
    for (const [id, name] of clientCaches) {
      if (live.has(id)) inUse.add(name);
      else clientCaches.delete(id);
    }
  } catch {}
  for (const name of await caches.keys()) {
    if (name.startsWith(PREFIX) && !inUse.has(name)) await caches.delete(name);
  }
}

// Downloads every shell file fresh and commits them as one complete listen-shell-v<N> snapshot.
async function stage(minVersion = 0) {
  const existing = await latestComplete();
  if (minVersion > 0 && existing && versionOf(existing) >= minVersion) {
    return { name: existing, version: versionOf(existing) };
  }
  if (staging) return staging;
  staging = (async () => {
    const fetched = await Promise.all(FILES.map(async (file) => {
      const response = await fetch(new Request(file, { cache: 'no-store' }));
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${file}`);
      return [file, response];
    }));
    // GitHub Pages stamps the files of one publish within a few seconds. Times further apart mean a
    // publish is still spreading, so give up rather than keep a mix; the next check tries again.
    const times = fetched.map(([, r]) => Date.parse(r.headers.get('last-modified')));
    if (fetched.every(([, r]) => r.headers.get('server') === 'GitHub.com')
      && Math.max(...times) - Math.min(...times) > 15_000) {
      throw new Error('A new version is still being published');
    }
    const verEntry = fetched.find(([f]) => f === 'js/version.js');
    const verText = await verEntry[1].clone().text();
    const version = Number(/VERSION\s*=\s*(\d+)/.exec(verText)?.[1]);
    if (!Number.isInteger(version) || version < 2 || version < minVersion) {
      throw new Error(`Unexpected shell version ${version}`);
    }
    const name = PREFIX + version;
    const cache = await caches.open(name);
    if (await cache.match(READY)) return { name, version };
    try {
      for (const [file, response] of fetched) {
        if (file === 'index.html') await cache.put('./', response.clone());
        await cache.put(file, response);
      }
      await cache.put(READY, new Response(String(version)));
    } catch (error) {
      await caches.delete(name);
      throw error;
    }
    return { name, version };
  })().finally(() => { staging = null; });
  return staging;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const hadVersioned = !!(await latestComplete());
    await stage();
    // Skip waiting on first install or upgrade from legacy v6 (which reloads directly);
    // versioned upgrades activate cleanly on reload or when no old tab is mid-load.
    if (!hadVersioned) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    activeName = await latestComplete();
    activeCache = activeName ? await caches.open(activeName) : null;
    // Remove legacy v1 cache and any incomplete shell caches; keep complete versions until navigation switches.
    for (const name of await caches.keys()) {
      if (!name.startsWith(PREFIX) || name === activeName) continue;
      if (name === LEGACY) { await caches.delete(name); continue; }
      const c = await caches.open(name);
      if (!(await c.match(READY))) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (event.data?.type !== 'STAGE') return;
  const port = event.ports?.[0];
  event.waitUntil(
    stage(Number(event.data.version) || 0)
      .then((res) => port?.postMessage({ ok: true, version: res.version }))
      .catch((err) => port?.postMessage({ ok: false, error: err?.message || 'stage failed' }))
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== location.origin || url.searchParams.has('check')) return;

  event.respondWith((async () => {
    if (request.mode === 'navigate') {
      const latest = await latestComplete();
      if (latest) {
        if (latest !== activeName) { activeName = latest; activeCache = await caches.open(latest); }
        const cache = await openShell(latest);
        if (event.resultingClientId) clientCaches.set(event.resultingClientId, latest);
        event.waitUntil(pruneShells(latest));
        const hit = (await cache.match(request, { ignoreSearch: true })) || (await cache.match('index.html'));
        if (hit) return hit;
      }
      // No complete cache yet (e.g. storage cleared): load from network and stage in the background.
      event.waitUntil(stage().catch(() => {}));
      return fetch(request);
    }

    const chosenName = (event.clientId && clientCaches.get(event.clientId)) || activeName || (activeName = await latestComplete());
    const cache = await openShell(chosenName);
    if (cache) {
      const hit = await cache.match(request, { ignoreSearch: true });
      if (hit) return hit;
    }
    return fetch(request);
  })());
});
