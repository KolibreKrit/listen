// Keeps the page itself working fast and offline using atomic, versioned shell caches so repeat
// visits start immediately without ever mixing files from two releases.
// Songs and pictures are cached separately by the page (js/offline.js) and never touched here.
const PREFIX = 'listen-shell-v';
const LEGACY = 'listen-shell-v1';
const META = 'listen-shell-meta';
const READY = './__shell-ready';
const CLIENT_PREFIX = './__client/';
const PIN_GRACE_MS = 60_000;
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
let metaCache = null;
let staging = null;
let stagingName = null; // protects an in-progress stage() cache from concurrent pruneShells()
const clientCaches = new Map(); // clientId → { name, at }

async function openMeta() {
  if (!metaCache) metaCache = await caches.open(META);
  return metaCache;
}

function parsePin(text) {
  if (!text) return null;
  const sep = text.indexOf('|');
  if (sep < 0) return { name: text, at: 0 };
  return { name: text.slice(0, sep), at: Number(text.slice(sep + 1)) || 0 };
}

async function pinClient(clientId, name) {
  if (!clientId || !name) return;
  const at = Date.now();
  clientCaches.set(clientId, { name, at });
  try {
    await (await openMeta()).put(CLIENT_PREFIX + clientId, new Response(`${name}|${at}`));
  } catch {}
}

async function clientShell(clientId) {
  if (!clientId) return null;
  const mem = clientCaches.get(clientId);
  if (mem) return mem.name;
  try {
    const hit = await (await openMeta()).match(CLIENT_PREFIX + clientId);
    if (hit) {
      const pin = parsePin(await hit.text());
      if (pin?.name) {
        clientCaches.set(clientId, pin);
        return pin.name;
      }
    }
  } catch {}
  return null;
}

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

// Removes unused shell caches while preserving the active release, any cache currently staging,
// live tabs, and reserved navigation pins still within PIN_GRACE_MS.
async function pruneShells(keep, protectClientId = null) {
  const now = Date.now();
  const inUse = new Set([keep, stagingName].filter(Boolean));
  let live;
  let meta;
  try {
    live = new Set((await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).map((c) => c.id));
    meta = await openMeta();
  } catch {
    // If client enumeration or metadata storage fails, avoid deleting potentially active caches.
    return;
  }

  const protectedClient = (id, at) => live.has(id) || id === protectClientId || (at > 0 && now - at < PIN_GRACE_MS);

  for (const [id, pin] of [...clientCaches]) {
    if (protectedClient(id, pin.at)) inUse.add(pin.name);
    else clientCaches.delete(id);
  }

  try {
    for (const req of await meta.keys()) {
      const idx = req.url.indexOf('/__client/');
      if (idx < 0) continue;
      const id = req.url.slice(idx + '/__client/'.length);
      const res = await meta.match(req);
      const pin = res ? parsePin(await res.text()) : null;
      if (pin?.name && protectedClient(id, pin.at)) {
        inUse.add(pin.name);
        clientCaches.set(id, pin);
      } else {
        await meta.delete(req);
      }
    }
  } catch {
    return;
  }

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
      && !times.some(Number.isNaN)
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
    stagingName = name;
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
  })().finally(() => { staging = null; stagingName = null; });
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
      if (!name.startsWith(PREFIX) || name === activeName || name === stagingName) continue;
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
        const navClientId = event.resultingClientId || null;
        // Serialize pin + prune so the reserved navigation client is always pinned and protected.
        event.waitUntil((async () => {
          if (navClientId) await pinClient(navClientId, latest);
          await pruneShells(latest, navClientId);
        })());
        const hit = (await cache.match(request, { ignoreSearch: true })) || (await cache.match('index.html'));
        if (hit) return hit;
      }
      // No complete cache yet (e.g. storage cleared): load from network and stage in the background.
      event.waitUntil(stage().catch(() => {}));
      return fetch(request);
    }

    const pinned = await clientShell(event.clientId);
    const chosenName = pinned || activeName || (activeName = await latestComplete());
    const cache = await openShell(chosenName);
    if (cache) {
      const hit = await cache.match(request, { ignoreSearch: true });
      if (hit) return hit;
    }
    return fetch(request);
  })());
});
