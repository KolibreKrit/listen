// Favorites and plays. Each device appends to its own events file in the private app folder and
// never touches another device's file, so two devices saving at once cannot lose anything.
// An optional extras.json adds a baseline, song statuses and singer pictures; see docs/drive-data.md.
import { store } from './store.js';
import { listening } from './library.js';

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 12);

export function createSync({ drive, onChange, log }) {
  let device = store.get('device', null);
  if (!device) { device = newId(); store.set('device', device); }
  const label = /iPhone|iPad|Android|Macintosh|Windows/.exec(navigator.userAgent)?.[0] || 'browser';

  const storedEvents = store.getLarge('events', null);
  let fileId = store.get('eventsFile', null);
  const mine = storedEvents
    ? { device: storedEvents.device || device, label: storedEvents.label || label, events: Array.isArray(storedEvents.events) ? storedEvents.events : [] }
    : { device, label, events: [] };

  // If IndexedDB was degraded or a known Drive events file exists without local events, block
  // uploads until pull() recovers this device's existing Drive file so we never overwrite history.
  let needsRecovery = store.largeDegraded() || (!!fileId && !storedEvents);
  let dirty = !needsRecovery && (typeof storedEvents?._dirty === 'boolean' ? storedEvents._dirty : store.get('eventsDirty', false));

  let others = store.getLarge('others', []);
  let extras = store.getLarge('extras', null);
  let pictures = store.getLarge('pictures', {});
  let timer = null;
  let writing = Promise.resolve();
  let wantKeepalive = false;
  let heard = listening(extras, [mine, ...others]);
  let rev = 1;

  const persistMine = () => {
    // Store events and dirty flag atomically in the same record (strip _dirty on Drive upload).
    store.setLarge('events', { device: mine.device, label: mine.label, events: mine.events, _dirty: dirty });
    store.set('eventsDirty', null); // clear legacy split flag
  };

  const rebuild = () => { heard = listening(extras, [mine, ...others]); rev++; onChange(); };

  function mergeRemoteMine(remote) {
    if (!remote || !Array.isArray(remote.events)) return;
    const bySeq = new Map();
    for (const e of remote.events) if (e && Number.isInteger(e.seq)) bySeq.set(e.seq, e);
    // Keep any local events recorded before recovery completed; re-sequence conflicts after remote max.
    let maxSeq = 0;
    for (const seq of bySeq.keys()) if (seq > maxSeq) maxSeq = seq;
    let resequenced = false;
    for (const e of mine.events) {
      if (!e) continue;
      if (bySeq.has(e.seq)) {
        const existing = bySeq.get(e.seq);
        if (existing.at === e.at && existing.type === e.type && existing.track === e.track) continue;
        maxSeq += 1;
        bySeq.set(maxSeq, { ...e, seq: maxSeq });
        resequenced = true;
      } else {
        if (e.seq > maxSeq) maxSeq = e.seq;
        bySeq.set(e.seq, e);
      }
    }
    mine.events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    if (resequenced) dirty = true;
    persistMine();
  }

  function record(type, track, value) {
    const last = mine.events[mine.events.length - 1];
    const event = { seq: (last?.seq || 0) + 1, at: new Date().toISOString(), type, track, ...(value === undefined ? {} : { value }) };
    mine.events.push(event);
    dirty = true;
    persistMine();
    // Apply incrementally in O(1) instead of re-folding every event from every device.
    let s = heard.get(track);
    if (!s) { s = { favorite: false, plays: 0, lastPlayed: null }; heard.set(track, s); }
    if (type === 'favorite') s.favorite = !!value;
    if (type === 'play') {
      s.plays += 1;
      if (!s.lastPlayed || event.at > s.lastPlayed) s.lastPlayed = event.at;
    }
    rev++;
    onChange();
    clearTimeout(timer);
    timer = setTimeout(push, 2000);
  }

  // Saves this device's append-only events file. Runs one write at a time; anything recorded
  // meanwhile goes in the next write. Refuses to upload while history recovery is pending.
  function push({ keepalive = false } = {}) {
    clearTimeout(timer);
    timer = null;
    if (keepalive) wantKeepalive = true;
    if (needsRecovery || !dirty || !drive.authed()) return writing;
    writing = writing.catch(() => {}).then(async () => {
      if (needsRecovery || !dirty || !drive.authed()) { wantKeepalive = false; return; }
      const count = mine.events.length;
      const ka = wantKeepalive;
      wantKeepalive = false;
      const payload = JSON.stringify({ device: mine.device, label: mine.label, events: mine.events });
      fileId = await drive.writeFile(`events-${device}.json`, payload, 'application/json', fileId, { keepalive: ka });
      store.set('eventsFile', fileId);
      if (mine.events.length === count) {
        dirty = false;
        persistMine();
      } else {
        push({ keepalive: wantKeepalive });
      }
    }).catch((error) => log(`Couldn't save favorites and plays to Drive: ${error.message}`));
    return writing;
  }

  // Reads the other devices' events, the extras file and the picture list from the app folder.
  // If local history could not be loaded (e.g. IDB failure), recovers our own Drive file first.
  async function pull() {
    const files = await drive.appFiles();
    const myFileName = `events-${device}.json`;
    const myRemoteFile = files.find((f) => f.name === myFileName);
    const extrasFile = files.find((f) => f.name === 'extras.json');
    const theirs = files.filter((f) => /^events-.+\.json$/.test(f.name) && f.name !== myFileName);
    const folder = files.find((f) => f.name === 'pictures' && f.mimeType === 'application/vnd.google-apps.folder');

    const shouldRecover = needsRecovery || (!mine.events.length && !!myRemoteFile);
    let recoveredOk = !shouldRecover;
    const [nextExtras, nextOthers, picFiles, myRemote] = await Promise.all([
      extrasFile ? drive.readJson(extrasFile.id).catch((error) => { log(`Couldn't read extras.json: ${error.message}`); return extras; }) : null,
      Promise.all(theirs.map((f) => drive.readJson(f.id).catch(() => null))),
      folder ? drive.children(folder.id) : [],
      shouldRecover && myRemoteFile
        ? drive.readJson(myRemoteFile.id).then((data) => ({ ok: true, data })).catch((error) => { log(`Couldn't recover ${myFileName}: ${error.message}`); return { ok: false, data: null }; })
        : Promise.resolve({ ok: true, data: null }),
    ]);

    if (shouldRecover) {
      if (myRemoteFile) {
        if (myRemote.ok && myRemote.data) {
          fileId = myRemoteFile.id;
          store.set('eventsFile', fileId);
          mergeRemoteMine(myRemote.data);
          recoveredOk = true;
        }
      } else if (!store.largeDegraded()) {
        // No remote file exists for this device and storage is healthy.
        recoveredOk = true;
      }
      needsRecovery = !recoveredOk;
    }

    extras = nextExtras;
    others = nextOthers.filter((f) => f?.events);
    pictures = Object.fromEntries(picFiles.map((f) => [f.name, { id: f.id, modified: f.modifiedTime }]));
    store.setLarge('extras', extras);
    store.setLarge('others', others);
    store.setLarge('pictures', pictures);
    rebuild();
    push();
  }

  // Flush pending favorites/plays immediately when backgrounding or leaving the page.
  const flushOnLeave = () => { if (!needsRecovery && dirty && drive.authed()) push({ keepalive: true }); };
  window.addEventListener('pagehide', flushOnLeave);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushOnLeave(); });

  return {
    heard: () => heard,
    version: () => rev,
    extras: () => extras,
    // The picture file for a singer, if the extras file names one and it is in pictures/.
    picture: (singer) => pictures[extras?.pictures?.[singer]] || null,
    favorite: (track, value) => record('favorite', track.name, value),
    played: (track) => record('play', track.name),
    pull,
    push,
    device,
  };
}
