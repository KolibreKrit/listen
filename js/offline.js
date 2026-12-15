// Songs and pictures kept on this device in Cache Storage, so they play with no network or sign-in.
const AUDIO = 'listen-audio-v1';
const PICTURES = 'listen-pictures-v1';
const base = new URL('./', location.href).href;
const key = (kind, id, version) => `${base}__${kind}/${id}?v=${encodeURIComponent(version || '')}`;
const usable = typeof caches !== 'undefined';
const opened = new Map();

function open(name) {
  if (!usable) return Promise.reject(new Error('This browser cannot keep songs offline'));
  if (!opened.has(name)) {
    const p = caches.open(name).catch((error) => { opened.delete(name); throw error; });
    opened.set(name, p);
  }
  return opened.get(name);
}

export const offline = {
  usable,
  // Ids of the songs on this device whose saved copy matches the version in Drive.
  async songs(tracks) {
    if (!usable) return new Set();
    const cache = await open(AUDIO);
    const kept = new Set((await cache.keys()).map((r) => r.url));
    return new Set(tracks.filter((t) => kept.has(key('audio', t.id, t.modified))).map((t) => t.id));
  },
  async song(track) {
    if (!usable) return null;
    const hit = await (await open(AUDIO)).match(key('audio', track.id, track.modified));
    return hit ? hit.blob() : null;
  },
  async keepSong(track, blob) {
    const cache = await open(AUDIO);
    const target = key('audio', track.id, track.modified);
    for (const request of await cache.keys())
      if (request.url !== target && request.url.includes(`/__audio/${track.id}?`)) await cache.delete(request); // older versions
    await cache.put(target, new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/mpeg' } }));
  },
  async forgetSongs(keepIds = new Set()) {
    if (!usable) return;
    const cache = await open(AUDIO);
    for (const request of await cache.keys()) {
      const id = new URL(request.url).pathname.split('/').pop();
      if (!keepIds.has(id)) await cache.delete(request);
    }
  },
  async picture(id, version) {
    if (!usable) return null;
    const hit = await (await open(PICTURES)).match(key('picture', id, version));
    return hit ? hit.blob() : null;
  },
  async keepPicture(id, version, blob) {
    if (usable) await (await open(PICTURES)).put(key('picture', id, version), new Response(blob));
  },
  async usage() {
    const estimate = await navigator.storage?.estimate?.().catch(() => null);
    return estimate ? { used: estimate.usage || 0, quota: estimate.quota || 0 } : null;
  },
  async persist() {
    return navigator.storage?.persist?.().catch(() => false) ?? false;
  },
};
