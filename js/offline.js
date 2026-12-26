// Songs and pictures kept on this device in Cache Storage, so they play with no network or sign-in.
import { audioCache as AUDIO } from './store.js';

const PICTURES = 'listen-pictures-v1';
const base = new URL('./', location.href).href;
const key = (kind, id, version) => `${base}__${kind}/${id}?v=${encodeURIComponent(version || '')}`;
const pathKey = (kind, id) => `${base}__${kind}/${id}`;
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
    // Indexed lookup by path instead of scanning every key in the audio cache.
    const existing = await cache.keys(new Request(pathKey('audio', track.id)), { ignoreSearch: true });
    for (const request of existing) {
      if (request.url !== target) await cache.delete(request); // older versions
    }
    await cache.put(target, new Response(blob, { headers: { 'Content-Type': blob.type || 'audio/mpeg' } }));
  },
  // Deletes the songs whose id passes the test, checked again for each one as its turn comes.
  async forgetSongs(test) {
    if (!usable) return;
    const cache = await open(AUDIO);
    for (const request of await cache.keys()) {
      const id = new URL(request.url).pathname.split('/').pop();
      if (test(id)) await cache.delete(request);
    }
  },
  async picture(id, version) {
    if (!usable) return null;
    const hit = await (await open(PICTURES)).match(key('picture', id, version));
    return hit ? hit.blob() : null;
  },
  async keepPicture(id, version, blob) {
    if (!usable) return;
    const cache = await open(PICTURES);
    const target = key('picture', id, version);
    const existing = await cache.keys(new Request(pathKey('picture', id)), { ignoreSearch: true });
    for (const request of existing) {
      if (request.url !== target) await cache.delete(request); // older versions
    }
    await cache.put(target, new Response(blob));
  },
  async persist() {
    return navigator.storage?.persist?.().catch(() => false) ?? false;
  },
};
