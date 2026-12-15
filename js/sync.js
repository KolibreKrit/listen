// Favorites and plays. Each device appends to its own events file in the private app folder and
// never touches another device's file, so two devices saving at once cannot lose anything.
// An optional extras.json (written by a companion tool such as svpstarter) adds a baseline,
// song statuses and singer pictures; see README.
import { store } from './store.js';
import { listening } from './library.js';

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36)).slice(0, 12);

export function createSync({ drive, onChange, log }) {
  let device = store.get('device', null);
  if (!device) { device = newId(); store.set('device', device); }
  const label = /iPhone|iPad|Android|Macintosh|Windows/.exec(navigator.userAgent)?.[0] || 'browser';
  const mine = store.get('events', null) || { device, label, events: [] };
  let others = store.get('others', []);
  let extras = store.get('extras', null);
  let pictures = store.get('pictures', {});
  let fileId = store.get('eventsFile', null);
  let dirty = store.get('eventsDirty', false);
  let timer = null;
  let writing = Promise.resolve();
  let heard = listening(extras, [mine, ...others]);
  let rev = 1;

  const rebuild = () => { heard = listening(extras, [mine, ...others]); rev++; onChange(); };

  function record(type, track, value) {
    const last = mine.events[mine.events.length - 1];
    const event = { seq: (last?.seq || 0) + 1, at: new Date().toISOString(), type, track, ...(value === undefined ? {} : { value }) };
    mine.events.push(event);
    store.set('events', mine);
    dirty = true;
    store.set('eventsDirty', true);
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

  // Saves this device's events file. Runs one write at a time; anything recorded meanwhile
  // goes in the next write.
  function push() {
    if (!dirty || !drive.authed()) return writing;
    writing = writing.catch(() => {}).then(async () => {
      if (!dirty || !drive.authed()) return;
      const count = mine.events.length;
      fileId = await drive.writeFile(`events-${device}.json`, JSON.stringify(mine), 'application/json', fileId);
      store.set('eventsFile', fileId);
      if (mine.events.length === count) { dirty = false; store.set('eventsDirty', false); }
      else push();
    }).catch((error) => log(`Couldn't save favorites and plays to Drive: ${error.message}`));
    return writing;
  }

  // Reads the other devices' events, the extras file and the picture list from the app folder.
  async function pull() {
    const files = await drive.appFiles();
    const extrasFile = files.find((f) => f.name === 'extras.json');
    const theirs = files.filter((f) => /^events-.+\.json$/.test(f.name) && f.name !== `events-${device}.json`);
    const folder = files.find((f) => f.name === 'pictures' && f.mimeType === 'application/vnd.google-apps.folder');
    const [nextExtras, nextOthers, picFiles] = await Promise.all([
      extrasFile ? drive.readJson(extrasFile.id).catch((error) => { log(`Couldn't read extras.json: ${error.message}`); return extras; }) : null,
      Promise.all(theirs.map((f) => drive.readJson(f.id).catch(() => null))),
      folder ? drive.children(folder.id) : [],
    ]);
    extras = nextExtras;
    others = nextOthers.filter((f) => f?.events);
    pictures = Object.fromEntries(picFiles.map((f) => [f.name, { id: f.id, modified: f.modifiedTime }]));
    store.set('extras', extras);
    store.set('others', others);
    store.set('pictures', pictures);
    rebuild();
    push();
  }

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
    pending: () => dirty,
    device,
  };
}
