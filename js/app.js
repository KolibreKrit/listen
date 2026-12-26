// The page: renders the library, the player bar and the two sheets (player, settings), and wires
// taps to the modules. Everything that touches Drive goes through `drive`; everything that
// decides what to show is in library.js.
import { store } from './store.js';
import { createDrive, SignInNeeded } from './drive.js';
import { createSync } from './sync.js';
import { createPlayer } from './player.js';
import { createLog } from './log.js';
import { offline } from './offline.js';
import { icon, rowIcon, iconSprite } from './icons.js';
import { swipePlayer, reorder, pullDown } from './gestures.js';
import * as motion from './motion.js';
import { VERSION } from './version.js';
import * as lib from './library.js';

await store.init();
document.body.insertAdjacentHTML('afterbegin', iconSprite);

const config = window.LISTEN_CONFIG || {};
const demo = new URLSearchParams(location.search).has('demo');
const appFolderName = config.appFolder || 'Listen app data';
const diag = createLog();
const log = diag.log;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

const els = {
  playAll: $('playAll'),
  shuffleAll: $('shuffleAll'),
  download: $('download'),
  main: document.querySelector('main'),
  settingsBtn: $('settingsBtn'),
  banners: $('banners'),
  search: $('search'),
  start: $('start'),
  controls: $('controls'),
  loading: $('loading'),
  shown: $('shown'),
  tracks: $('tracks'),
  empty: $('empty'),
  bar: $('bar'),
  barProgress: $('barProgress'),
  barArt: $('barArt'),
  barTitle: $('barTitle'),
  barMeta: $('barMeta'),
  barToggle: $('barToggle'),
  barNext: $('barNext'),
  player: $('player'),
  sheet: $('sheet'),
  head: $('head'),
  singerBack: $('singerBack'),
  singerArt: $('singerArt'),
  title: $('title'),
  searchBtn: $('searchBtn'),
  filterBtn: $('filterBtn'),
  searchHead: $('searchHead'),
  menu: $('menu'),
  toast: $('toast'),
  tip: $('tip'),
};

// What the list shows is in the address, so it survives a reload and can be shared.
function readAddress() {
  const q = new URLSearchParams(location.search);
  const sort = q.get('sort');
  return {
    search: q.get('search') || '',
    filter: q.get('show') || 'all',
    sort: lib.SORTS.some(([key]) => key === sort) ? sort : store.get('sort', 'saved'),
    playlist: q.get('playlist') || store.get('playlist', null), // a folder's id
    singer: q.get('singer'), // the singer whose songs are showing, instead of a playlist
  };
}
function address() {
  const url = new URL(location.href);
  const put = (key, value) => { if (value) url.searchParams.set(key, value); else url.searchParams.delete(key); };
  put('singer', ui.singer);
  put('playlist', !ui.singer && shownPlaylist()?.id);
  put('show', ui.filter !== 'all' && ui.filter);
  put('sort', ui.sort);
  put('search', ui.search.trim());
  return url.href.replace(/([?&]demo)=(?=[&#]|$)/, '$1');
}
let addressTimer = null;
function saveAddress(state = history.state) {
  clearTimeout(addressTimer);
  history.replaceState(state, '', address());
}

const firstFolders = demo ? ['Demo songs', 'Demo music'] : config.folders || [];
const TO_FIND = 'find:'; // starts the id of a folder that's only known by what config.js calls it

// Up to version 9 there was one folder and "Other songs". The old data stays until the new is saved.
async function fromVersion9() {
  const old = ['folder', 'otherFolder', 'otherFiles'], folder = store.get('folder', null);
  if (!folder || store.get('lists', null)) return null;
  if (demo) { for (const key of [...old, 'files', 'playlist']) store.set(key, null); return null; } // its folders are other ones now
  const others = store.get('otherFiles', []), top = others[0]?.path?.split('/')[0];
  let other = store.get('otherFolder', null); // version 9 forgot it whenever it couldn't load it
  if (!other && firstFolders[1]) other = { id: TO_FIND + firstFolders[1], name: top || firstFolders[1] };
  const lists = [folder, other].filter(Boolean).map(({ id, name }) => ({ id, name }));
  const files = new Map([...(other ? others.map((f) => ({ list: other.id, ...f })) : []),
    ...store.getLarge('files', []).map((f) => ({ list: folder.id, folder: folder.name, ...f }))].map((f) => [f.id, f]));
  const v9 = { lists, home: folder.id, files: [...files.values()] };
  const shown = { main: folder.id, other: other?.id }, playlist = store.get('playlist', 'main');
  const savedFiles = await store.setLargeAsync('files', v9.files);
  const saved = savedFiles && store.set('home', v9.home) && store.set('paths', other ? { [other.id]: top || other.name } : {})
    && store.set('playlist', shown[playlist] || playlist) && store.set('lists', lists);
  if (saved) for (const key of old) store.set(key, null);
  return v9;
}
const v9 = await fromVersion9();

const ui = {
  ...readAddress(),
  sheet: null,                       // 'player' | 'settings' | 'folders' | null
  lists: v9?.lists || store.get('lists', []), // the chosen folders, { id, name }; each is a playlist
  files: v9?.files || store.getLarge('files', []), // the songs in them, see `lib.arrange`
  home: v9?.home || store.get('home', null),  // the folder whose songs are known by file name alone
  sorting: false,                          // a song in the queue is being dragged
  refreshing: false,
  pulled: false,                     // the reload came from pulling the list down
  refreshedAt: 0,
  error: null,
  errorAt: null,                     // the part of Settings it belongs to: 'account' | 'reload' | null
  offline: new Set(),
  keep: store.get('keep', true),
  update: false,
  seeking: false,
  queueOpen: false,                  // the player shows the queue instead of the picture
  queueShown: 0,                     // how many songs of it
};
let allTracks = [];  // every song, so the queue can keep playing one playlist while another shows
let tracks = [];     // the songs of the playlist on screen
let trackById = new Map();
let tracksGen = 0;
let offlineGen = 0;
let picGen = 0;
let wasAuthed = false;

const drive = demo ? (await import('./demo.js')).createDemoDrive() : createDrive({ clientId: config.clientId, appFolderName, onAuth });
const sync = createSync({ drive, log, onChange: () => { render(); } });
diag.attach(drive, sync.device);

function onAuth(kind) {
  if (kind === 'signed-in') {
    log(`Signed in to Google; good until ${time(drive.expiresAt())}`);
    fail(null);
    if (!ui.refreshedAt || !allTracks.length) refresh(); else { sync.push(); diag.save(); downloadNew(); runDownloads(); }
  }
  if (kind === 'expired') log('Google sign-in ran out (Drive said 401)');
  render();
}

// ---------- Pictures ----------
const pictureUrls = new Map(); // singer → { url, key, status, retryAt }
const initialsCache = new Map(); // singer → initials HTML
const picRevKey = (file) => `${file.id}:${file.modified || ''}`;
let picFlushScheduled = false;
function syncPictures() {
  let changed = false;
  for (const [singer, known] of [...pictureUrls]) {
    const file = sync.picture(singer);
    if (!file) {
      if (known.url) URL.revokeObjectURL(known.url);
      pictureUrls.delete(singer);
      changed = true;
    } else if (known.key !== picRevKey(file)) {
      changed = true;
    }
  }
  // Bump picGen so rows/bar/player re-check sync.picture() for newly mapped or updated singers.
  if (changed || sync.extras()?.pictures) picGen++;
}
function flushPictures() {
  if (picFlushScheduled) return;
  picFlushScheduled = true;
  queueMicrotask(() => {
    picFlushScheduled = false;
    picGen++;
    render();
    player.refreshSession();
  });
}
function picture(singer) {
  const file = sync.picture(singer);
  const known = pictureUrls.get(singer);
  if (!file) {
    if (known?.url) URL.revokeObjectURL(known.url);
    if (known) pictureUrls.delete(singer);
    return null;
  }
  const revKey = picRevKey(file);
  if (known && known.key === revKey) {
    if (known.status !== 'failed' || Date.now() < known.retryAt) return known.url || null;
  }
  const prevUrl = known?.url || null;
  const prevKey = known?.key || '';
  pictureUrls.set(singer, { url: prevUrl, key: revKey, status: 'loading', retryAt: 0 });
  (async () => {
    let blob = await offline.picture(file.id, file.modified);
    if (!blob && drive.authed()) { blob = await drive.download(file.id); await offline.keepPicture(file.id, file.modified, blob).catch(() => {}); }
    const cur = pictureUrls.get(singer);
    if (!cur || cur.key !== revKey) return;
    if (!blob) {
      if (prevUrl) pictureUrls.set(singer, { url: prevUrl, key: prevKey, status: 'ready', retryAt: 0 });
      else pictureUrls.delete(singer);
      return;
    }
    const nextUrl = URL.createObjectURL(blob);
    pictureUrls.set(singer, { url: nextUrl, key: revKey, status: 'ready', retryAt: 0 });
    if (prevUrl) queueMicrotask(() => URL.revokeObjectURL(prevUrl));
    flushPictures();
  })().catch(() => {
    const cur = pictureUrls.get(singer);
    if (cur && cur.key === revKey) {
      // Allow retrying transient failures after a short backoff instead of permanently suppressing them.
      pictureUrls.set(singer, { url: prevUrl, key: revKey, status: 'failed', retryAt: Date.now() + 30_000 });
    }
  });
  return prevUrl;
}
const hue = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
function initials(singer) {
  let html = initialsCache.get(singer);
  if (!html) {
    const letters = singer.replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '♪';
    html = `<span class="initials" style="--h:${hue(singer)}">${esc(letters)}</span>`;
    initialsCache.set(singer, html);
  }
  return html;
}
// The singers' pictures, sharing one square.
const artSingers = (track) => (track.singers.length ? track.singers.slice(0, 3) : [track.title]);
const artCacheKey = (track) => `${track.id}:${picGen}:${artSingers(track).join('\0')}`;
function artItems(track) {
  return artSingers(track).map((s) => {
    const url = picture(s);
    return url ? `<img src="${esc(url)}" alt="" width="44" height="44" loading="lazy" decoding="async">` : initials(s);
  }).join('');
}
function art(track) {
  const singers = artSingers(track);
  return `<span class="art" data-n="${singers.length}" aria-hidden="true">${artItems(track)}</span>`;
}

// ---------- Shared In-Flight Audio Fetches & Player ----------
// Deduplicates concurrent downloads (including progressive streams) keyed by file revision.
const activeFetches = new Map(); // `${id}:${modified}` → { promise, controller, refs }
const fetchKey = (track) => `${track.id}:${track.modified || ''}`;
function fetchAudio(track, signal) {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  const key = fetchKey(track);
  let entry = activeFetches.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, refs: 0, promise: null };
    entry.promise = drive.download(track.id, controller.signal).finally(() => {
      if (activeFetches.get(key) === entry) activeFetches.delete(key);
    });
    activeFetches.set(key, entry);
  }
  entry.refs++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.refs--;
    if (entry.refs <= 0) {
      if (activeFetches.get(key) === entry) activeFetches.delete(key);
      entry.controller?.abort();
    }
  };
  const onAbort = () => release();
  signal?.addEventListener('abort', onAbort, { once: true });
  return new Promise((resolve, reject) => {
    const failAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', failAbort, { once: true });
    entry.promise.then((blob) => {
      signal?.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', failAbort);
      if (signal?.aborted) reject(new DOMException('Aborted', 'AbortError'));
      else resolve(blob);
    }, (error) => {
      signal?.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', failAbort);
      reject(error);
    });
  });
}

function saveIfKept(track, blob) {
  if (!ui.keep || !offline.usable || leftOut.has(track.id)) return;
  saving.add(track.id);
  save(track, blob, () => saving.has(track.id)).then(render)
    .catch((error) => log(`Couldn't keep “${track.title}” on this device: ${error.message}`))
    .finally(() => saving.delete(track.id));
}

async function source(track, signal) {
  const saved = await offline.song(track);
  if (saved) return saved;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const started = performance.now();
  const blob = await fetchAudio(track, signal);
  log(`Downloaded “${track.title}”: ${lib.megabytes(blob.size)} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  saveIfKept(track, blob);
  return blob;
}

async function streamSource(track, signal) {
  if (typeof drive.stream !== 'function') return null;
  const key = fetchKey(track);
  if (ui.offline.has(track.id) || activeFetches.has(key)) return null;
  const saved = await offline.song(track);
  if (saved) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  // Register the active stream in activeFetches so concurrent batch downloads wait on its completed
  // Blob instead of opening a duplicate network transfer for the same track revision.
  let resolveBlob, rejectBlob;
  const promise = new Promise((res, rej) => { resolveBlob = res; rejectBlob = rej; });
  promise.catch(() => {}); // avoid unhandled rejection if no batch waiter attached
  const entry = { controller: null, refs: 1, promise };
  activeFetches.set(key, entry);
  let settled = false;
  const finish = (ok, val) => {
    if (settled) return;
    settled = true;
    if (activeFetches.get(key) === entry) activeFetches.delete(key);
    if (ok) resolveBlob(val); else rejectBlob(val);
  };

  let response;
  try {
    response = await drive.stream(track.id, signal);
  } catch (error) {
    finish(false, error);
    throw error;
  }
  return {
    response,
    onComplete: (blob) => { finish(true, blob); saveIfKept(track, blob); },
    onAbort: () => finish(false, new DOMException('Aborted', 'AbortError')),
  };
}

const player = createPlayer({
  source,
  streamSource,
  log,
  onChange: (what) => {
    if (what === 'time') { renderTime(); return; }
    render();
    if (!player.state.loading && queued.length) runDownloads();
    if (inUse && !undo && player.current()?.id !== inUse) deleteRemoved();
  },
  onPlayed: (track) => { sync.played(track); log(`Counted a play of “${track.title}”`); },
  artwork: (track) => {
    const url = track.singers.map((s) => picture(s)).find(Boolean);
    return [...(url ? [{ src: url, sizes: '512x512' }] : []), { src: new URL('icons/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }];
  },
});

// Taps that may need Drive: sign in first (inside the tap, as iOS requires), then act.
function needsSignIn(track) { return !drive.authed() && !(track && ui.offline.has(track.id)); }
function fail(message, at = null) { ui.error = message; ui.errorAt = at; }
function withDrive(track, action, at) {
  if (!needsSignIn(track)) { action(); return; }
  if (navigator.onLine === false) { toast('No connection'); return; }
  if (!drive.ready()) { fail('Google sign-in is still loading. Try again in a moment.', at); render(); return; }
  drive.signIn().then(action, (error) => { fail(error.closed ? null : error.message, at); log(`Sign-in didn't finish: ${error.message}`); render(); });
}

// ---------- Library ----------
function build({ silent = false } = {}) {
  const extras = sync.extras()?.tracks || {};
  allTracks = ui.files.map((f) => lib.makeTrack(f, extras[f.path || f.name]));
  trackById = new Map(allTracks.map((t) => [t.id, t]));
  showPlaylist();
  cancelChunks();
  rowPool.clear();
  renderedIds = null; // the rows on screen are out of date, even if the new list is empty
  prevCurrentId = null;
  player.setTracks(allTracks, { silent });
}

const inPlaylist = (id) => allTracks.filter((t) => t.list === id);
const shownPlaylist = () => ui.lists.find((l) => l.id === ui.playlist) || ui.lists[0];
function showPlaylist() {
  if (ui.singer) {
    tracks = allTracks.filter((t) => t.people.some((p) => lib.sameSinger(p, ui.singer)));
    tracksGen++;
    if (tracks.length || !allTracks.length) return;
    ui.singer = null; // their last song is gone
    saveAddress();
  }
  tracks = inPlaylist(shownPlaylist()?.id);
  tracksGen++;
}

// Sorts what was found in Drive into the playlists. A folder in `failed` keeps the songs it had.
// Unless `sure`, a folder that didn't load may hold another, so the paths aren't settled yet.
function putInPlaylists(found, failed = new Set(), sure = true) {
  const known = store.get('paths', {});
  const { files, paths } = lib.arrange(found, ui.lists, { home: ui.home, paths: known });
  if (sure) store.set('paths', { ...known, ...Object.fromEntries(ui.lists.filter((l) => !failed.has(l.id)).map((l) => [l.id, paths[l.id]])) });
  const loaded = files.filter((f) => !failed.has(f.list)), ids = new Set(loaded.map((f) => f.id));
  const before = ui.files.filter((f) => failed.has(f.list) && !ids.has(f.id));
  ui.files = ui.lists.flatMap((l) => (failed.has(l.id) ? before : loaded).filter((f) => f.list === l.id));
  store.setLarge('files', ui.files);
  build({ silent: true });
}

// The first time, the folders come from config.js. Choosing none afterwards is a choice too.
// Returns what went wrong, if anything.
async function findFirstFolders() {
  if (v9 || store.get('lists', null)) return null;
  const results = await Promise.allSettled(firstFolders.map((name) => drive.findFolder(name)));
  const problem = results.find((r) => r.reason)?.reason;
  if (problem instanceof SignInNeeded) throw problem;
  ui.lists = results.map((r) => r.value).filter(Boolean);
  if (results[0]?.value) { ui.home = results[0].value.id; store.set('home', ui.home); }
  if (problem) fail(problem.message);
  else if (ui.lists.length) store.set('lists', ui.lists);
  return problem;
}

// Puts the folder that was found in place of the one still to find.
function foundFolder(old, { id, name }) {
  const swap = (lists) => (lists.some((l) => l.id === id) ? lists.filter((l) => l.id !== old) : lists.map((l) => (l.id === old ? { id, name } : l)));
  ui.lists = swap(ui.lists);
  store.set('lists', ui.lists);
  if (foldersEls) foldersEls.ticked = swap(foldersEls.ticked);
  ui.files = ui.files.map((f) => (f.list === old ? { ...f, list: id } : f));
  store.setLarge('files', ui.files);
  const { [old]: path, ...paths } = store.get('paths', {});
  store.set('paths', path ? { [id]: path, ...paths } : paths);
  if (ui.playlist === old) { ui.playlist = id; store.set('playlist', id); }
  if (wholeLists.delete(old)) { wholeLists.add(id); saveDownloads(); }
  build({ silent: true });
}

async function refresh() {
  if (ui.refreshing) return;
  if (!drive.authed()) { render(); return; }
  const at = ui.sheet === 'settings' ? 'reload' : null; // where a problem shows
  ui.refreshing = true; fail(null); render();
  try {
    const failed = new Map(); // folder id → message
    const missing = await findFirstFolders();
    let sure = !missing || missing.status === 404; // whether every folder that may hold another one loaded
    const failedToLoad = (l) => (error) => {
      if (error instanceof SignInNeeded) throw error;
      if (error.status !== 404) sure = false;
      failed.set(l.id, `Couldn’t load “${l.name}”: ${error.status === 404 ? 'it’s no longer in your Drive' : error.message}`);
      return { folders: [], files: [] };
    };
    for (const l of ui.lists.filter((x) => x.id.startsWith(TO_FIND)))
      await drive.findFolder(l.id.slice(TO_FIND.length)).then((folder) => foundFolder(l.id, folder)).catch(failedToLoad(l));
    const lists = ui.lists, ids = new Set(lists.map((l) => l.id));
    const [trees] = await Promise.all([
      Promise.all(lists.filter((l) => !failed.has(l.id)).map((l) => drive.tree([l], ids).catch(failedToLoad(l)))),
      sync.pull().then(syncPictures).catch((error) => log(`Couldn't read the ${appFolderName} folder: ${error.message}`)),
    ]);
    if (ui.lists !== lists) { ui.refreshing = false; await refresh(); return; } // folders were chosen meanwhile
    if (failed.size) { fail([...failed.values()][0], at); for (const message of failed.values()) log(message); }
    if (failed.size < lists.length || !lists.length) {
      ui.refreshedAt = Date.now();
      const paths = store.get('paths', {}), keep = new Set(failed.keys());
      if (!sure) for (const l of lists) if (!paths[l.id] && ui.files.some((f) => f.list === l.id)) keep.add(l.id); // its songs' names could change
      putInPlaylists(lib.together(...trees), keep, sure);
      found = foldersEls && found ? lib.together(found, ...trees) : null; // what Folders found is older
      saveAddress();
      await findKept();
      downloadNew();
      log(`Loaded ${lists.map((l) => `${inPlaylist(l.id).length} songs from “${l.name}”`).join(', ')}`);
    }
  } catch (error) {
    if (!(error instanceof SignInNeeded)) { fail(`Couldn’t load your music: ${error.message}`, at); log(ui.error); }
  } finally {
    ui.refreshing = false;
    ui.pulled = false;
    render();
  }
}

let sortedCache = null;
let visCache = null;
function visible() {
  const heardGen = sync.version();
  if (visCache
    && visCache.tracksGen === tracksGen
    && visCache.offlineGen === offlineGen
    && visCache.heardGen === heardGen
    && visCache.search === ui.search
    && visCache.filter === ui.filter
    && visCache.sort === ui.sort) {
    return visCache;
  }
  const heard = sync.heard();
  const sortUsesHeard = ui.sort === 'plays' || ui.sort === 'played';
  if (!sortedCache
    || sortedCache.tracksGen !== tracksGen
    || sortedCache.sort !== ui.sort
    || (sortUsesHeard && sortedCache.heardGen !== heardGen)) {
    // Sort once per playlist/sort order; filtering & search preserve order with zero Intl.Collator cost.
    sortedCache = { tracksGen, sort: ui.sort, heardGen, list: lib.sort(tracks, ui.sort, heard) };
  }
  const all = lib.filters(tracks, heard, ui.offline);
  const chosen = all.find((f) => f.key === ui.filter) || all[0]; // a shared address can name a status no song has now
  const onlyHeardChanged = visCache
    && visCache.tracksGen === tracksGen
    && visCache.offlineGen === offlineGen
    && visCache.search === ui.search
    && visCache.filter === ui.filter
    && visCache.sort === ui.sort;
  const onlyOfflineChanged = visCache
    && visCache.tracksGen === tracksGen
    && visCache.heardGen === heardGen
    && visCache.search === ui.search
    && visCache.filter === ui.filter
    && visCache.sort === ui.sort;

  let list;
  if (onlyHeardChanged && ui.filter !== 'favorites' && !sortUsesHeard) {
    list = visCache.list;
  } else if (onlyOfflineChanged && ui.filter !== 'downloaded') {
    list = visCache.list;
  } else {
    const filtered = chosen.key === 'all' ? sortedCache.list : sortedCache.list.filter(chosen.test);
    list = lib.search(filtered, ui.search);
  }
  visCache = { tracksGen, offlineGen, heardGen, search: ui.search, filter: ui.filter, sort: ui.sort, all, chosen, list };
  return visCache;
}

// ---------- Rendering ----------
let nowId = null;    // the song that's on, as last shown
let toward = null;   // which way the listener is going through the queue: 1 or -1
let turned = 0;      // which way the last change of song went, 0 if it's from somewhere else
function render() {
  const view = visible();
  const id = player.current()?.id || null;
  if (id !== nowId) {
    // The next song also starts by itself or from the lock screen. Then the old one's place tells.
    turned = toward ?? (!nowId ? 0 : player.peek(-1)?.id === nowId ? 1 : player.peek(1)?.id === nowId ? -1 : 0);
    nowId = id;
  }
  const waiting = !els.loading.hidden;
  renderBanners();
  renderStart();
  renderHead(view);
  renderList(view);
  if (waiting && els.loading.hidden) motion.enter(els.tracks);
  renderBar();
  renderSheets();
  renderTime();
}
// Songs change through this, so the picture moves the way the listener goes.
function go(way, change) {
  toward = way;
  try { change(); } finally { toward = null; }
}

let lastEmptyDisabled = null, lastHeadSig = null;
function renderHead(view = visible()) {
  const empty = !view.list.length;
  if (empty !== lastEmptyDisabled) {
    els.playAll.disabled = empty;
    els.shuffleAll.disabled = empty;
    lastEmptyDisabled = empty;
  }
  renderDownload(view.list);
  els.main.classList.toggle('reloading', ui.refreshing && ui.pulled);

  const name = ui.singer;
  const bare = els.controls.hidden; // nothing to search or filter
  const playlist = shownPlaylist()?.name;
  const sig = [name, bare, playlist, ui.searching, tracksGen, picGen].join('\0');
  if (sig === lastHeadSig) return;
  lastHeadSig = sig;
  const wasSearching = els.head.hidden;
  els.head.hidden = ui.searching && !bare;
  els.searchHead.hidden = !els.head.hidden;
  if (els.head.hidden && !wasSearching) {
    motion.play(els.search.parentElement, [{ clipPath: 'inset(-4px -4px -4px 70% round 14px)', opacity: 0 }, { clipPath: 'inset(-4px round 14px)', opacity: 1 }]); // grows from its button
  } else if (wasSearching && !els.head.hidden) motion.appear(els.head, 0, 0);
  els.singerBack.hidden = els.singerArt.hidden = !name;
  els.settingsBtn.hidden = !!name;
  els.searchBtn.hidden = els.filterBtn.hidden = bare;
  if (name) {
    const voices = [...new Set(tracks.flatMap((t) => t.singers).filter((v) => lib.sameSinger(lib.singerName(v), name)))];
    els.singerArt.innerHTML = art({ singers: [voices.find((v) => picture(v)) || voices[0] || name], title: name });
    els.title.textContent = name;
  } else if (playlist) {
    els.title.innerHTML = `<button data-action="openPlaylists" aria-haspopup="dialog"><span>${esc(playlist)}</span>${icon.down}</button>`;
  } else els.title.textContent = 'Listen';
}

// Downloads whatever the list shows: a playlist, a singer, a filter or a search.
let lastDownloadSig = null;
function renderDownload(list) {
  const state = !list.length ? 'none' : list.some((t) => isQueued(t.id)) ? 'busy' : list.every((t) => ui.offline.has(t.id)) ? 'done' : 'none';
  const share = state === 'busy' ? list.filter((t) => ui.offline.has(t.id)).length / list.length : 0;
  const sig = [state, share, !list.length].join();
  if (sig === lastDownloadSig) return;
  const was = els.download.dataset.state;
  lastDownloadSig = sig;
  els.download.hidden = !offline.usable;
  els.download.disabled = !list.length;
  els.download.dataset.state = state;
  if (state !== 'busy' || was !== 'busy') {
    motion.swapIcon(els.download, { none: icon.download, done: icon.downloaded, busy: icon.downloading }[state]);
    els.download.setAttribute('aria-label', { none: 'Download these songs', done: 'Remove downloads', busy: 'Stop downloading' }[state]);
  }
  if (state === 'busy') els.download.querySelector('circle + circle').style.strokeDashoffset = 100 - share * 100;
}

function banner(tone, text, button = '') {
  return `<div class="banner" data-tone="${tone}"><span>${text}</span>${button}</div>`;
}
let lastBannersHtml = null;
function renderBanners() {
  const out = [];
  const offlineNow = navigator.onLine === false;
  document.body.classList.toggle('no-connection', offlineNow);
  if (ui.update) out.push(banner('info', 'New version available', '<button class="small" data-action="reload">Reload</button>'));
  if (offlineNow) out.push(banner('warn', ui.offline.size ? 'No connection. Downloaded songs still play.' : 'No connection'));
  else if (drive.configured && !drive.authed() && allTracks.length) out.push(banner('info', 'Signed out of Google', '<button class="small" data-action="signIn">Sign in</button>'));
  if (ui.error) out.push(banner('warn', esc(ui.error), `<button class="icon" data-action="dismiss" aria-label="Dismiss">${icon.close}</button>`));
  const html = out.join('');
  if (html === lastBannersHtml) return;
  lastBannersHtml = html;
  const before = new Set([...els.banners.children].map((el) => el.textContent));
  motion.slide([els.start, els.controls, els.loading, els.tracks, els.empty], () => { els.banners.innerHTML = html; });
  for (const el of els.banners.children) if (!before.has(el.textContent)) motion.appear(el, 0, -8);
}

// ---------- Before there are songs ----------
const googleButton = `<button class="google" data-action="signIn">${icon.google}Sign in with Google</button>`;
els.loading.innerHTML = '<li class="track"><span class="track-main"><span class="lead"></span><span class="art"></span><span class="copy"><i></i><i></i></span></span></li>'.repeat(8);

function startHtml() {
  if (!drive.configured) return '<p>Google sign-in isn’t set up for this copy of Listen.</p><a class="button primary" href="https://github.com/KolibreKrit/listen#run-your-own-copy" target="_blank" rel="noopener">Set up Google sign-in</a>';
  if (!drive.authed() && !allTracks.length) return googleButton;
  if (drive.authed() && !ui.lists.length && !ui.refreshing) return '<button class="primary" data-action="openFolders">Choose folders</button>';
  if (drive.authed() && !ui.refreshedAt) return '<button class="primary" data-action="refresh">Reload songs</button>'; // a banner says what went wrong
  return `<p>No songs in “${esc(shownPlaylist()?.name)}”</p><button class="primary" data-action="openFolders">Choose folders</button>`;
}
let lastStartHtml = '';
function renderStart() {
  const loading = !tracks.length && ui.refreshing;
  const html = tracks.length || loading ? '' : startHtml();
  els.loading.hidden = !loading;
  els.controls.hidden = !!html;
  if (html === lastStartHtml) return;
  lastStartHtml = html;
  els.start.hidden = !html;
  els.start.innerHTML = html;
}

// ---------- Song List (surgical DOM updates + reusable row pool) ----------
// A filter hides songs, so it says so above the list, where a tap also removes it.
const filterLabel = (f) => `${f.tone ? `<span class="dot" data-tone="${esc(f.tone)}"></span>` : ''}${esc(f.label)}`;
let lastShownKey = 'all';
function renderShown(chosen) {
  if (chosen.key === lastShownKey) return;
  lastShownKey = chosen.key;
  els.shown.hidden = chosen.key === 'all';
  els.shown.innerHTML = filterLabel(chosen) + icon.close;
  els.shown.setAttribute('aria-label', `Showing ${chosen.label}. Show all songs`);
}

const rowPool = new Map(); // id → row descriptor
let renderedIds = [];
let prevCurrentId = null;
let lastListHeardGen = -1;
let lastListOfflineGen = -1;
let lastListPicGen = -1;
let lastListPlaying = null;
let lastListLoading = null;
let chunkGen = 0;
let chunkFrame = 0;
let pendingScrollTop = 0;
function cancelChunks() {
  chunkGen++;
  if (chunkFrame) { cancelAnimationFrame(chunkFrame); chunkFrame = 0; }
  els.tracks.style.paddingBottom = '';
}

// What a tap on the row does.
function leadHtml(current, playing, loading) {
  if (current && loading) return '<span class="spinner"></span>';
  return current && playing ? rowIcon.pause : rowIcon.play;
}
// A song that matches its source is the ordinary case, so only the other statuses show.
const statusOf = (t) => (t.status && t.status.tone !== 'current' ? t.status : null);

const rowLabel = (t, pausing, fav) => (pausing ? `Pause ${t.title}` : `Play ${t.title} by ${t.byline}`) + (fav ? ', favorite' : '');

function rowHtml(t, current, playing, loading, fav, kept) {
  const status = statusOf(t);
  return `<li class="track"${current ? ' data-current' : ''}${kept ? ' data-kept' : ''}>
    <button class="track-main" data-action="play" data-id="${t.id}" aria-label="${esc(rowLabel(t, current && playing, fav))}">
      <span class="lead">${leadHtml(current, playing, loading)}</span>${art(t)}
      <span class="copy"><span class="title">${esc(t.title)}</span><span class="meta"><span class="artist">${esc(t.byline)}</span>${status ? `<span class="status" title="${esc(status.detail || '')}"><span class="dot" data-tone="${esc(status.tone)}"></span>${esc(status.label)}</span>` : ''}</span></span>
      <span class="fav"${fav ? '' : ' hidden'}>${rowIcon.starFilled}</span>
    </button>
    <button class="icon more" data-action="more" data-id="${t.id}" aria-haspopup="dialog" aria-label="More for ${esc(t.title)}">${rowIcon.more}</button>
  </li>`;
}

function indexRow(li, t, current, playing, loading, fav, kept) {
  const mainBtn = li.firstElementChild;
  const leadEl = mainBtn.firstElementChild;
  const artEl = leadEl.nextElementSibling;
  const favEl = mainBtn.lastElementChild;
  const row = { li, t, mainBtn, leadEl, artEl, favEl, current, playing, loading, fav, kept, picVer: picGen };
  rowPool.set(t.id, row);
  return row;
}

const rowTemplate = document.createElement('template');
function createRow(t, current, playing, loading, fav, kept) {
  rowTemplate.innerHTML = rowHtml(t, current, playing, loading, fav, kept);
  return indexRow(rowTemplate.content.firstElementChild, t, current, playing, loading, fav, kept);
}

function patchRowPlayState(row, current, playing, loading) {
  if (row.current !== current) {
    if (current) row.li.setAttribute('data-current', '');
    else row.li.removeAttribute('data-current');
  }
  const lead = leadHtml(current, playing, loading);
  if (lead !== leadHtml(row.current, row.playing, row.loading)) motion.swapIcon(row.leadEl, lead);
  const wasPlaying = row.current && row.playing;
  const isPlaying = current && playing;
  if (wasPlaying !== isPlaying) row.mainBtn.setAttribute('aria-label', rowLabel(row.t, isPlaying, row.fav));
  row.current = current;
  row.playing = playing;
  row.loading = loading;
}

function patchRowFav(row, fav) {
  if (row.fav === fav) return;
  row.fav = fav;
  row.favEl.hidden = !fav;
  if (fav) motion.pop(row.favEl.firstElementChild);
  row.mainBtn.setAttribute('aria-label', rowLabel(row.t, row.current && row.playing, fav));
}

function patchRowKept(row, kept) {
  if (row.kept === kept) return;
  row.kept = kept;
  row.li.toggleAttribute('data-kept', kept); // with no connection, the others are dimmed
}

function patchRowArt(row) {
  if (row.picVer === picGen) return;
  row.picVer = picGen;
  rowTemplate.innerHTML = art(row.t);
  const next = rowTemplate.content.firstElementChild;
  row.artEl.replaceWith(next);
  row.artEl = next;
}

function sameIds(list) {
  if (!renderedIds || list.length !== renderedIds.length) return false;
  for (let i = 0; i < list.length; i++) if (list[i].id !== renderedIds[i]) return false;
  return true;
}

let lastEmptyHidden = null, lastEmptyText = '';
let lastSearch = ui.search;
// Rows slide when songs come, go or move, except while typing a search, where results should just be there.
function renderList(view = visible(), { plain = false } = {}) {
  const typing = !!ui.search && ui.search !== lastSearch;
  lastSearch = ui.search;
  const same = sameIds(view.list) && view.chosen.key === lastShownKey;
  if (same || plain || typing) drawList(view); else motion.reflow(els.tracks, () => drawList(view));
}
function drawList({ chosen, list }) {
  renderShown(chosen);

  const heard = sync.heard();
  const heardGen = sync.version();
  const now = player.current();
  const nowId = now?.id || null;
  const playing = player.state.playing;
  const loading = player.state.loading;

  if (sameIds(list)) {
    // Fast path: list order is unchanged — patch only the specific rows whose state changed!
    if (nowId !== prevCurrentId || playing !== lastListPlaying || loading !== lastListLoading) {
      if (prevCurrentId && prevCurrentId !== nowId) {
        const oldRow = rowPool.get(prevCurrentId);
        if (oldRow) patchRowPlayState(oldRow, false, false, false);
      }
      if (nowId) {
        const curRow = rowPool.get(nowId);
        if (curRow) patchRowPlayState(curRow, true, playing, loading);
      }
      prevCurrentId = nowId;
      lastListPlaying = playing;
      lastListLoading = loading;
    }
    if (heardGen !== lastListHeardGen) {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const row = rowPool.get(t.id);
        if (row) patchRowFav(row, !!heard.get(t.name)?.favorite);
      }
      lastListHeardGen = heardGen;
    }
    if (offlineGen !== lastListOfflineGen) {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const row = rowPool.get(t.id);
        if (row) patchRowKept(row, ui.offline.has(t.id));
      }
      lastListOfflineGen = offlineGen;
    }
    if (picGen !== lastListPicGen) {
      for (let i = 0; i < list.length; i++) {
        const row = rowPool.get(list[i].id);
        if (row) patchRowArt(row);
      }
      lastListPicGen = picGen;
    }
  } else if (rowPool.size === 0 && list.length > 0) {
    // Cold initial render: render rows covering the current/target scroll viewport immediately;
    // chunk remaining rows across frames while reserving list height so scroll position never clamps.
    cancelChunks();
    const targetScroll = Math.max(scrollY, pendingScrollTop);
    const needed = Math.ceil((targetScroll + innerHeight) / 60) + 15;
    const initialCount = list.length > 120 ? Math.min(list.length, Math.max(60, needed)) : list.length;
    els.tracks.innerHTML = list.slice(0, initialCount).map((t) =>
      rowHtml(t, nowId === t.id, playing, loading, !!heard.get(t.name)?.favorite, ui.offline.has(t.id))
    ).join('');
    const children = els.tracks.children;
    for (let i = 0; i < initialCount; i++) {
      const t = list[i];
      indexRow(children[i], t, nowId === t.id, playing, loading, !!heard.get(t.name)?.favorite, ui.offline.has(t.id));
    }
    renderedIds = list.map((t) => t.id);
    prevCurrentId = nowId;
    lastListPlaying = playing;
    lastListLoading = loading;
    lastListHeardGen = heardGen;
    lastListOfflineGen = offlineGen;
    lastListPicGen = picGen;
    if (initialCount < list.length) {
      els.tracks.style.paddingBottom = `${(list.length - initialCount) * 60}px`;
      const gen = chunkGen;
      let offset = initialCount;
      const appendChunk = () => {
        chunkFrame = 0;
        if (gen !== chunkGen) return;
        const end = Math.min(offset + 120, list.length);
        const h = sync.heard();
        const cur = player.current()?.id || null;
        const p = player.state.playing, l = player.state.loading;
        rowTemplate.innerHTML = list.slice(offset, end).map((t) =>
          rowHtml(t, cur === t.id, p, l, !!h.get(t.name)?.favorite, ui.offline.has(t.id))
        ).join('');
        const frag = rowTemplate.content;
        const nodes = [...frag.children];
        for (let i = 0; i < nodes.length; i++) {
          const t = list[offset + i];
          indexRow(nodes[i], t, cur === t.id, p, l, !!h.get(t.name)?.favorite, ui.offline.has(t.id));
        }
        els.tracks.appendChild(frag);
        offset = end;
        els.tracks.style.paddingBottom = offset < list.length ? `${(list.length - offset) * 60}px` : '';
        if (offset < list.length) chunkFrame = requestAnimationFrame(appendChunk);
      };
      chunkFrame = requestAnimationFrame(appendChunk);
    }
  } else {
    // Order/filter/search changed: reuse existing <li> nodes from rowPool without re-parsing HTML!
    cancelChunks();
    const frag = document.createDocumentFragment();
    const nextIds = new Array(list.length);
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      nextIds[i] = t.id;
      const isCur = nowId === t.id;
      const fav = !!heard.get(t.name)?.favorite;
      const kept = ui.offline.has(t.id);
      let row = rowPool.get(t.id);
      if (!row) {
        row = createRow(t, isCur, playing, loading, fav, kept);
      } else {
        patchRowPlayState(row, isCur, playing, loading);
        patchRowFav(row, fav);
        patchRowKept(row, kept);
        patchRowArt(row);
      }
      frag.appendChild(row.li);
    }
    els.tracks.replaceChildren(frag);
    renderedIds = nextIds;
    prevCurrentId = nowId;
    lastListPlaying = playing;
    lastListLoading = loading;
    lastListHeardGen = heardGen;
    lastListOfflineGen = offlineGen;
    lastListPicGen = picGen;
  }

  const emptyHidden = !!list.length || !tracks.length;
  if (emptyHidden !== lastEmptyHidden) { els.empty.hidden = emptyHidden; lastEmptyHidden = emptyHidden; }
  const emptyText = ui.search.trim() ? `No songs match “${ui.search.trim()}”` : chosen.none || 'No songs';
  if (emptyText !== lastEmptyText) { els.empty.textContent = emptyText; lastEmptyText = emptyText; }
}

// ---------- Bottom Bar ----------
const lastBar = { shown: null, id: null, title: null, meta: null, problem: null, artKey: null, playing: null };
function renderBar() {
  const t = player.current();
  const shown = !!t;
  if (shown !== lastBar.shown) {
    motion.slide([els.main], () => { // on a wide screen, the player takes some of its room
      els.bar.hidden = !shown;
      document.body.classList.toggle('with-bar', shown);
    });
    if (shown) motion.play(els.bar, [{ transform: 'translateY(calc(100% + 30px))' }, { transform: 'none' }], { duration: 420 });
    lastBar.shown = shown;
  }
  if (!t) return;
  const p = player.state.problem;
  const meta = p ? p.message : player.state.loading ? 'Loading…' : t.byline;
  const isProblem = !!p;
  if (t.title !== lastBar.title) { els.barTitle.textContent = t.title; lastBar.title = t.title; }
  if (meta !== lastBar.meta) { els.barMeta.textContent = meta; lastBar.meta = meta; }
  if (isProblem !== lastBar.problem) { els.barMeta.classList.toggle('problem', isProblem); lastBar.problem = isProblem; }
  const artKey = artCacheKey(t);
  if (artKey !== lastBar.artKey) { els.barArt.innerHTML = art(t); lastBar.artKey = artKey; }
  if (t.id !== lastBar.id) {
    if (lastBar.id) for (const el of [els.barArt.firstElementChild, els.barTitle, els.barMeta]) motion.appear(el, turned * 14);
    lastBar.id = t.id;
  }
  if (player.state.playing !== lastBar.playing) {
    motion.swapIcon(els.barToggle, player.state.playing ? icon.pause : icon.play);
    els.barToggle.setAttribute('aria-label', player.state.playing ? 'Pause' : 'Play');
    lastBar.playing = player.state.playing;
  }
}

// ---------- Time / Progress ----------
let lastShare = -1, lastAtText = '', lastDurText = '', lastMax = -1;
function renderTime() {
  if (document.hidden) return;
  const a = player.audio, d = a.duration, at = a.currentTime || player.state.resumeAt || 0;
  const share = d > 0 && Number.isFinite(d) ? Math.min(1, at / d) : 0;
  if (Math.abs(share - lastShare) > 0.0005 || (share === 0 && lastShare !== 0)) {
    els.barProgress.style.transform = `scaleX(${share})`;
    lastShare = share;
  }
  if (playerEls && !ui.seeking) {
    const maxVal = Number.isFinite(d) ? d : 0;
    if (maxVal !== lastMax) { playerEls.seek.max = maxVal; lastMax = maxVal; }
    playerEls.seek.value = at;
    playerEls.seek.style.setProperty('--at', `${share * 100}%`);
    const atText = lib.clock(at);
    if (atText !== lastAtText) { playerEls.timeAt.textContent = atText; lastAtText = atText; }
    const durText = Number.isFinite(d) ? lib.clock(d) : '–:––';
    if (durText !== lastDurText) { playerEls.timeLeft.textContent = durText; lastDurText = durText; }
  }
}

// ---------- Persistent Sheets (Player & Settings) ----------
// With room for it, the player stays open beside the list and `ui.sheet` is only ever Settings or Folders.
const wide = matchMedia('(min-width: 1000px) and (min-height: 481px)');
let playerEls = null;
let settingsEls = null;
let foldersEls = null;
const playerShown = () => (wide.matches ? !!player.current() : ui.sheet === 'player');

function renderSheets() {
  if (ui.sheet === 'player' && !player.current()) {
    ui.sheet = null;
    saveAddress({ ...history.state, sheet: null });
  }
  if (playerShown()) renderPlayer(els.player);
  else playerEls = null; // `present` removes what it showed, here and below
  if (settingsEls && ui.sheet !== 'settings') settingsEls = null;
  if (foldersEls && ui.sheet !== 'folders') { const { ticked } = foldersEls; foldersEls = null; queueMicrotask(() => useFolders(ticked)); }
  if (ui.sheet === 'settings') renderSettings(els.sheet);
  if (ui.sheet === 'folders') renderFolders(els.sheet);
  motion.present(els.player, !!playerEls, wide.matches ? { side: true } : { dock: { bar: els.bar, small: els.barArt.firstElementChild, large: els.player.querySelector('.now .art') } });
  motion.present(els.sheet, !!(settingsEls || foldersEls));
  els.sheet.setAttribute('aria-modal', String(!(wide.matches && playerEls))); // beside it, the player stays usable
  document.body.classList.toggle('sheet-open', !!ui.sheet);
  els.main.inert = els.bar.inert = !!ui.sheet;
}
wide.addEventListener('change', () => motion.still(true, () => { if (wide.matches && ui.sheet === 'player') closeSheet(); render(); }));

function mountPlayer(sheet) {
  ui.queueShown = 20;
  sheet.setAttribute('role', wide.matches ? 'region' : 'dialog');
  sheet.innerHTML = `<div class="sheet-body player-sheet">
    <div class="sheet-head"><button class="icon" data-action="closeSheet" aria-label="Close player">${icon.down}</button></div>
    <div class="song-side">
    <div class="now"><div class="now-art"><span class="art" aria-hidden="true"></span></div>
      <div class="now-copy"><h2></h2><p class="now-artist"></p><p class="now-status" hidden></p></div>
      <button class="icon star" data-action="favorite"></button>
    </div>
    <section class="queue" aria-label="Queue"><ol class="up-next"></ol><button data-action="moreQueue">Show more</button><p class="empty">The queue is empty</p></section>
    </div>
    <div class="control-side">
    <p class="problem" hidden></p>
    <div class="seek-row"><input id="seek" type="range" min="0" step="0.1" aria-label="Position"><span id="timeAt" class="time">0:00</span><span id="timeLeft" class="time">–:––</span></div>
    <div class="controls">
      <button class="icon big" data-action="previous" aria-label="Previous">${icon.previous}</button>
      <button class="icon huge primary" id="sheetToggle" data-action="toggle"></button>
      <button class="icon big" data-action="next" aria-label="Next">${icon.next}</button>
    </div>
    <div class="modes">
      <button class="icon" id="shuffleBtn" data-action="shuffle" aria-label="Shuffle">${icon.shuffle}</button>
      <button class="icon" id="queueBtn" data-action="queue" aria-label="Queue">${icon.queue}</button>
      <button class="icon" id="repeatBtn" data-action="repeat"></button>
    </div>
    </div>
  </div>`;
  playerEls = {
    body: sheet.firstElementChild,
    now: sheet.querySelector('.now'),
    art: sheet.querySelector('.now .art'),
    title: sheet.querySelector('.now h2'),
    artist: sheet.querySelector('.now-artist'),
    status: sheet.querySelector('.now-status'),
    favBtn: sheet.querySelector('.now .star'),
    problem: sheet.querySelector('p.problem'),
    timeAt: $('timeAt'),
    seek: $('seek'),
    timeLeft: $('timeLeft'),
    shuffleBtn: $('shuffleBtn'),
    toggleBtn: $('sheetToggle'),
    repeatBtn: $('repeatBtn'),
    queueBtn: $('queueBtn'),
    queue: sheet.querySelector('.queue'),
    queueEmpty: sheet.querySelector('.queue .empty'),
    queueList: sheet.querySelector('.up-next'),
    queueMore: sheet.querySelector('[data-action="moreQueue"]'),
    last: {},
  };
  const seek = playerEls.seek;
  seek.addEventListener('input', () => {
    ui.seeking = true;
    const atText = lib.clock(+seek.value);
    playerEls.timeAt.textContent = atText;
    lastAtText = atText;
    seek.style.setProperty('--at', `${(seek.value / (seek.max || 1)) * 100}%`);
  });
  seek.addEventListener('change', () => { player.seek(+seek.value); ui.seeking = false; });
  // A row slides left to uncover Remove, and only one at a time.
  playerEls.queueList.addEventListener('scroll', (e) => {
    for (const li of playerEls.queueList.children) if (li !== e.target && li.scrollLeft) li.scrollLeft = 0;
  }, { capture: true, passive: true });
  lastAtText = ''; lastDurText = ''; lastMax = -1;
}

// The song's singers, each a button that opens all their songs.
function artistHtml(t) {
  if (!t.singers.length) return esc(t.byline);
  return t.singers.map((s) => `<button class="link" data-action="singer" data-singer="${esc(lib.singerName(s))}" aria-label="All songs by ${esc(lib.singerName(s))}">${esc(s)}</button>`).join(' &amp; ');
}

function upNextRow(u) {
  return `<li data-id="${u.id}"><button class="up-main" data-action="jump" data-id="${u.id}" aria-label="Play ${esc(u.title)} by ${esc(u.byline)}"><span class="lead">${rowIcon.play}</span>${art(u)}<span class="copy"><span class="title">${esc(u.title)}</span><span class="meta"><span class="artist">${esc(u.byline)}</span></span></span></button>
    <button class="icon grip" aria-label="Move ${esc(u.title)}: drag, or use the up and down arrow keys">${rowIcon.grip}</button>
    <button class="remove" data-action="dequeue" data-id="${u.id}" aria-label="Remove ${esc(u.title)} from the queue">${rowIcon.close}<span>Remove</span></button></li>`;
}

function renderPlayer(sheet) {
  const t = player.current();
  if (!playerEls) mountPlayer(sheet);

  const p = playerEls, last = p.last;
  const s = player.state;
  const heard = sync.heard().get(t.name);
  const fav = !!heard?.favorite;
  const settle = last.trackId && last.trackId !== t.id ? motion.turnCard(p.now, turned) : null;

  const artKey = artCacheKey(t);
  if (last.artKey !== artKey) { p.art.dataset.n = String(artSingers(t).length); p.art.innerHTML = artItems(t); last.artKey = artKey; }

  if (last.queueOpen !== ui.queueOpen) {
    const open = () => { p.now.parentElement.querySelector('.now.old')?.remove(); p.body.classList.toggle('show-queue', ui.queueOpen); };
    if (last.queueOpen === undefined) open();
    else {
      motion.reshape([p.art, p.title, p.artist, p.status, p.favBtn], open);
      if (ui.queueOpen) motion.appear(p.queue, 0, 24, { delay: 130, fill: 'backwards' }); // once the picture is out of its way
    }
    last.queueOpen = ui.queueOpen;
    p.queueBtn.setAttribute('aria-pressed', String(ui.queueOpen));
    p.queue.scrollTop = 0;
  }

  if (last.trackId !== t.id || last.title !== t.title) { p.title.textContent = t.title; last.title = t.title; }
  if (last.trackId !== t.id || last.artist !== t.byline) { p.artist.innerHTML = artistHtml(t); last.artist = t.byline; }

  const status = statusOf(t);
  const statusKey = status ? `${status.tone}\0${status.label}\0${status.detail || ''}` : '';
  if (last.statusKey !== statusKey) {
    last.statusKey = statusKey;
    p.status.hidden = !status;
    const label = status && `<span class="dot" data-tone="${esc(status.tone)}"></span>${esc(status.label)}`;
    p.status.innerHTML = !status ? '' : status.detail ? `<button class="status" data-tip="${esc(status.detail)}">${label}${icon.info}</button>` : `<span class="status">${label}</span>`;
  }

  if (last.favId !== t.id || last.fav !== fav) {
    p.favBtn.dataset.id = t.id;
    p.favBtn.setAttribute('aria-pressed', String(fav));
    p.favBtn.setAttribute('aria-label', fav ? 'Remove from favorites' : 'Add to favorites');
    p.favBtn.innerHTML = fav ? icon.starFilled : icon.star;
    if (fav && last.favId === t.id) motion.pop(p.favBtn.firstElementChild);
    last.favId = t.id;
    last.fav = fav;
  }

  const problemKey = s.problem ? `${s.problem.message}\0${!!s.problem.signIn}` : '';
  if (last.problemKey !== problemKey) {
    last.problemKey = problemKey;
    p.problem.hidden = !s.problem;
    if (s.problem) {
      p.problem.innerHTML = `${esc(s.problem.message)}${s.problem.signIn ? ' <button class="small" data-action="signIn">Sign in</button>' : ''}`;
    }
  }

  if (last.shuffle !== s.shuffle) {
    p.shuffleBtn.setAttribute('aria-pressed', String(s.shuffle));
    last.shuffle = s.shuffle;
  }

  const toggleState = s.loading ? 'loading' : s.playing ? 'playing' : 'paused';
  if (last.toggleState !== toggleState) {
    p.toggleBtn.setAttribute('aria-label', s.playing ? 'Pause' : 'Play');
    motion.swapIcon(p.toggleBtn, s.loading ? '<span class="spinner"></span>' : s.playing ? icon.pause : icon.play);
    last.toggleState = toggleState;
  }

  if (last.repeat !== s.repeat) {
    p.repeatBtn.setAttribute('aria-pressed', String(s.repeat !== 'off'));
    p.repeatBtn.setAttribute('aria-label', { off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[s.repeat]);
    motion.swapIcon(p.repeatBtn, s.repeat === 'one' ? icon.repeatOne : icon.repeat);
    last.repeat = s.repeat;
  }

  last.trackId = t.id;
  settle?.();
  if (ui.sorting) return; // the list under the finger stays as it is until the drop
  const upNext = player.upNext(ui.queueShown);
  const more = player.upNextCount() > upNext.length;
  const upNextKey = `${picGen}|${more}|${upNext.map((u) => u.id).join(',')}`;
  if (last.upNextKey !== upNextKey) {
    last.upNextKey = upNextKey;
    motion.reflow(p.queueList, () => {
      p.queueEmpty.hidden = !!upNext.length;
      p.queueList.innerHTML = upNext.map(upNextRow).join('');
      p.queueMore.hidden = !more;
    });
  }
}

const tipButton = (about) => `<button class="icon tip-button" aria-label="About ${about}">${icon.info}</button>`;
function mountSettings(sheet) {
  sheet.setAttribute('aria-label', 'Settings');
  sheet.innerHTML = `<div class="sheet-body settings">
    <div class="sheet-head"><h2>Settings</h2><button class="icon" data-action="closeSheet" aria-label="Close settings">${icon.close}</button></div>
    ${drive.configured ? `<section><h3>Google account${tipButton('signing in')}</h3>
      <div class="row set-account"></div>
      <p class="problem" data-at="account" role="alert" hidden></p>
    </section>` : ''}
    ${offline.usable ? `<section><h3>Downloads</h3>
      <label class="toggle">Download songs as they play<input type="checkbox" data-action="keep"></label>
    </section>` : ''}
    <section><h3>Troubleshooting</h3>
      <div class="stack">${drive.configured ? '<button data-action="refresh">Reload songs</button><p class="problem" data-at="reload" role="alert" hidden></p>' : ''}<button data-action="copyLog">Copy log</button></div>
    </section>
    <div class="about"><span>Version ${VERSION}</span><a class="button icon" href="https://github.com/KolibreKrit/listen" target="_blank" rel="noopener" aria-label="Source code on GitHub">${icon.github}</a></div>
  </div>`;
  const accountTip = sheet.querySelector('.tip-button');
  settingsEls = {
    account: sheet.querySelector('.set-account'),
    reload: sheet.querySelector('[data-action="refresh"]'),
    keepCheck: sheet.querySelector('input[data-action="keep"]'),
    problems: sheet.querySelectorAll('.problem'),
    last: {},
  };
  if (accountTip) accountTip.dataset.tip = 'Google asks you to sign in again every hour. Downloaded songs play without signing in.';
}
function renderSettings(sheet) {
  if (!settingsEls) mountSettings(sheet);
  const s = settingsEls, last = s.last;

  if (drive.configured) {
    const accountHtml = drive.authed()
      ? `${icon.google}<span class="account-name">${esc(store.get('email', null) || 'Signed in')}</span><button data-action="signOut">Sign out</button>`
      : googleButton;
    if (last.accountHtml !== accountHtml) { s.account.innerHTML = accountHtml; last.accountHtml = accountHtml; }

    s.reload.disabled = ui.refreshing || !ui.lists.length;
    s.reload.textContent = ui.refreshing ? 'Reloading songs' : 'Reload songs';
  }

  if (s.keepCheck) s.keepCheck.checked = ui.keep;

  for (const p of s.problems) {
    const text = ui.errorAt === p.dataset.at && ui.error || '';
    if (p.textContent !== text) p.textContent = text;
    p.hidden = !text;
  }
}

// ---------- Folders ----------
// Every folder with songs in it, to tick as playlists. The ticks count once this closes.
let found = null;       // see `lib.arrange`
let foundAt = 0;
let finding = false;
let findProblem = null;
let unread = new Set(); // chosen folders that didn't load, which keep the songs they had
async function findFolders() {
  finding = true; findProblem = null; renderSheets();
  try {
    let all = await drive.everything();
    const failed = new Set();
    for (const l of ui.lists) { // such as one that was opened from a link
      if (all.folders.some((f) => f.id === l.id)) continue;
      const loading = l.id.startsWith(TO_FIND) ? Promise.reject(new Error('not found yet')) : drive.tree([l]);
      all = lib.together(all, await loading.catch(() => { failed.add(l.id); return { folders: [l], files: [] }; }));
    }
    found = all;
    unread = failed;
    foundAt = Date.now();
  } catch (error) {
    if (!(error instanceof SignInNeeded)) { findProblem = `Couldn’t load your folders: ${error.message}`; log(findProblem); }
  } finally {
    finding = false;
    renderSheets();
  }
}
const linkedId = (text) => /folders\/([\w-]{10,})/.exec(text)?.[1];
let linkProblem = null;
async function openLink(text) {
  linkProblem = null;
  try {
    const folder = await drive.findFolder(text);
    found = lib.together(found, await drive.tree([folder]));
  } catch (error) { linkProblem = error.status === 404 ? 'This account can’t open that folder' : error.message; }
  renderSheets();
}

function mountFolders(sheet) {
  if (Date.now() - foundAt > 60_000) found = null;
  findProblem = null;
  sheet.setAttribute('aria-label', 'Folders');
  sheet.innerHTML = `<div class="sheet-body folders">
    <div class="sheet-head"><h2>Folders</h2><button class="icon" data-action="closeSheet" aria-label="Close folders">${icon.close}</button></div>
    <label class="search"><span class="search-icon">${icon.search}</span><input type="search" placeholder="Search or paste a link" autocomplete="off" autocorrect="off" spellcheck="false" aria-label="Search folders or paste a link"></label>
    <div class="results"></div>
  </div>`;
  const search = sheet.querySelector('input');
  foldersEls = { search, results: sheet.querySelector('.results'), ticked: ui.lists, first: new Set(ui.lists.map((l) => l.id)), cap: 50, html: null, ids: null };
  search.addEventListener('input', () => {
    const text = search.value, id = linkedId(text);
    foldersEls.cap = 50;
    linkProblem = null;
    if (id && found && !found.folders.some((f) => f.id === id)) openLink(text);
    renderSheets();
  });
}
function renderFolders(sheet) {
  if (!foldersEls) mountFolders(sheet);
  if (drive.authed() && !found && !finding && !findProblem) { findFolders(); return; }
  const f = foldersEls, text = f.search.value.trim(), id = linkedId(text), ticked = new Set(f.ticked.map((l) => l.id));
  let html = '', rows = [];
  if (!drive.authed() && !found) html = googleButton;
  else if (findProblem) html = `<p class="problem" role="alert">${esc(findProblem)}</p><button data-action="findFolders">Try again</button>`;
  else if (!found) html = `<ol class="loading" aria-hidden="true">${'<li class="folder"><span class="copy"><i></i><i></i></span></li>'.repeat(8)}</ol>`;
  else {
    const all = lib.folderChoices(found, ticked, id);
    rows = id ? all.filter((r) => r.id === id) : lib.search(all, text);
    rows.sort((a, b) => f.first.has(b.id) - f.first.has(a.id));
    if (!rows.length) {
      const known = found.folders.some((x) => x.id === id);
      html = id && !known && !linkProblem ? '<p class="empty"><span class="spinner"></span></p>'
        : `<p class="empty">${esc(id ? linkProblem || 'No songs in that folder' : text ? `No folders called “${text}”` : 'No songs in this Google account')}</p>`;
    }
  }
  f.search.parentElement.hidden = !found;
  const more = rows.length > f.cap;
  rows = rows.slice(0, f.cap);
  const ids = rows.map((r) => r.id).join() + more;
  if (rows.length && f.ids !== ids) {
    html = `<ol>${rows.map((r) => `<li><label class="folder">${icon.folder}<span class="copy"><span class="title">${esc(r.name)}</span><span class="meta"></span></span><input type="checkbox" data-action="tickFolder" data-id="${esc(r.id)}"></label></li>`).join('')}</ol>${more ? '<button data-action="moreFolders">Show more</button>' : ''}`;
  }
  if (rows.length ? f.ids !== ids : f.html !== html) f.results.innerHTML = html;
  f.ids = rows.length ? ids : null;
  f.html = html;
  f.results.querySelectorAll('.folder input').forEach((input, i) => {
    input.checked = ticked.has(rows[i].id);
    input.previousElementSibling.querySelector('.meta').textContent = rows[i].about; // changes with the ticks around it
  });
}
function tickFolder(id, on) {
  const { name } = found.folders.find((f) => f.id === id);
  foldersEls.ticked = on ? [...foldersEls.ticked, { id, name }] : foldersEls.ticked.filter((l) => l.id !== id);
  renderSheets();
}
async function useFolders(ticked) {
  const before = new Set(ui.lists.map((l) => l.id)), after = new Set(ticked.map((l) => l.id));
  const added = ticked.filter((l) => !before.has(l.id));
  if (!added.length && after.size === before.size) return;
  log(`Chose the folders ${ticked.map((l) => `“${l.name}”`).join(', ') || '(none)'}`);
  const left = new Set(allTracks.filter((t) => !after.has(t.list)).map((t) => t.id));
  ui.lists = ticked;
  store.set('lists', ui.lists);
  if (added.length || !after.has(ui.playlist)) ui.playlist = (added.at(-1) || ticked[0])?.id;
  store.set('playlist', ui.playlist);
  ui.filter = 'all';
  fail(null);
  putInPlaylists(found, unread);
  render();
  scrollTo(0, 0);
  saveAddress();
  // A folder's downloads go with it.
  for (const id of wholeLists) if (!after.has(id)) wholeLists.delete(id);
  saveDownloads();
  abortDownloads((id) => !trackById.has(id));
  await offline.forgetSongs((id) => left.has(id) && !trackById.has(id)).catch((error) => log(`Couldn’t remove downloads: ${error.message}`));
  for (const id of left) if (!trackById.has(id)) removing.delete(id);
  saveDownloads();
  await findKept();
  render();
}

// ---------- Song menu, messages and singers ----------
let toastTimer = null;
let undo = null; // { text, run, left, since } of the message with Undo; `left` is how long it still shows
function say(text, next, ms) {
  els.toast.textContent = text;
  els.toast.classList.add('shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(next, ms);
}
// Another message only interrupts the one with Undo, which comes back for the rest of its time.
function toast(text) {
  if (undo?.since) { undo.left -= Date.now() - undo.since; undo.since = 0; }
  say(text, undo ? offerUndo : hideToast, 2600);
}
function offerUndo() {
  undo.since = Date.now();
  say(undo.text, hideToast, Math.max(undo.left, 2000));
  els.toast.insertAdjacentHTML('beforeend', '<button data-action="undo">Undo</button>');
}

// An explanation that shows next to its button, on a tap or under a mouse.
let tipFor = null;
function showTip(button) {
  tipFor = button;
  els.tip.textContent = button.dataset.tip;
  els.tip.hidden = false;
  const at = button.getBoundingClientRect(), tip = els.tip.getBoundingClientRect();
  const below = at.bottom + 6;
  els.tip.style.left = `${Math.max(16, Math.min(at.left, innerWidth - tip.width - 16))}px`;
  els.tip.style.top = `${below + tip.height > innerHeight - 16 ? at.top - tip.height - 6 : below}px`;
}
function hideTip() { tipFor = null; els.tip.hidden = true; }
const onTipHover = (e) => {
  if (e.pointerType !== 'mouse') return;
  const button = e.target.closest?.('[data-tip]');
  if (button) showTip(button); else if (tipFor) hideTip();
};
for (const root of [els.player, els.sheet]) {
  root.addEventListener('pointerover', onTipHover);
  root.addEventListener('pointerleave', () => { if (tipFor) hideTip(); });
}
els.sheet.addEventListener('scroll', hideTip, { passive: true });

function showMenu(label, html, close = 'Cancel') {
  els.menu.setAttribute('aria-label', label);
  els.menu.innerHTML = `${html}<button class="menu-cancel" data-action="closeMenu">${close}</button>`;
  els.menu.inert = false; // it may still be on its way out
  els.menu.showModal();
}
function hideToast() {
  clearTimeout(toastTimer);
  els.toast.classList.remove('shown');
  for (const button of els.toast.querySelectorAll('button')) button.disabled = true; // out of the keyboard's way too
  undo = null;
  deleteRemoved();
}
function openMenu(t) {
  const item = (action, svg, label, extra = '') => `<button data-action="${action}" data-id="${t.id}" ${extra}>${svg}<span>${esc(label)}</span></button>`;
  const more = (name) => allTracks.some((x) => x !== t && x.people.some((p) => lib.sameSinger(p, name)));
  const people = t.people.filter((name) => more(name) && !(ui.singer && lib.sameSinger(name, ui.singer)));
  const fav = !!sync.heard().get(t.name)?.favorite;
  showMenu(t.title, `<div class="menu-head">${art(t)}<span class="copy"><span class="title">${esc(t.title)}</span><span class="meta"><span class="artist">${esc(t.byline)}</span></span></span></div>
    ${item('favorite', fav ? icon.starFilled : icon.star, fav ? 'Remove from favorites' : 'Add to favorites')}
    ${item('playNext', icon.playNext, 'Play next')}
    ${item('addToQueue', icon.queueAdd, 'Add to queue')}
    ${!offline.usable ? '' : ui.offline.has(t.id) ? item('removeDownload', icon.remove, 'Remove download') : isQueued(t.id) ? item('stopDownload', icon.close, 'Stop downloading') : item('download', icon.download, 'Download')}
    ${people.map((name) => item('singer', icon.singer, `All songs by ${name}`, `data-singer="${esc(name)}"`)).join('')}`);
}
function openPlaylists() {
  const now = shownPlaylist();
  showMenu('Playlist', ui.lists.map((l) => `<button data-action="playlist" data-id="${esc(l.id)}" aria-current="${l === now}"><span>${esc(l.name)}</span>${l === now ? icon.check : ''}</button>`).join('')
    + `<button data-action="openFolders">${icon.add}<span>Add or remove folders</span></button>`);
}
// Filters and sorting apply at once, so the list behind shows the result.
function openFilters() {
  const { all, chosen } = visible();
  const chip = (action, key, label, on) => `<button class="chip" data-action="${action}" data-key="${esc(key)}" aria-pressed="${on}">${label}</button>`;
  const group = (label, chips) => `<div role="group" aria-label="${label}"><h3>${label}</h3><div class="chips">${chips}</div></div>`;
  showMenu('Filter and sort',
    group('Show', all.map((f) => chip('filter', f.key, filterLabel(f), f === chosen)).join(''))
    + group('Sort by', lib.SORTS.map(([key, label]) => chip('sort', key, label, key === ui.sort)).join('')), 'Done');
}
function choose(el) {
  for (const chip of el.closest('.chips')?.children || []) chip.setAttribute('aria-pressed', String(chip === el));
}

function enqueue(id, next) {
  els.menu.close();
  const t = byId(id);
  if (!t) return;
  if (!player.current()) { withDrive(t, () => player.playList([t.id], t.id, { shuffle: false })); return; } // nothing to come after: play it
  const added = player.enqueue(t.id, next);
  if (added) log(`Queued “${t.title}”${next ? ' to play next' : ''}`);
  toast(!added ? `“${t.title}” is playing now` : next ? `“${t.title}” plays next` : `“${t.title}” added to the queue`);
}

// ---------- Going back ----------
// A singer's songs, the player, Settings and search are each a step in the browser's history, so
// the phone's back gesture leaves them. What a step holds: `page` tells the lists apart, `back` is
// how many steps lead to the list a singer was opened from, `top` is the place in the list, and
// `sheet` and `searching` say what's open over it.
let page = history.state?.page || 0;
const sheetIn = (state) => (state?.sheet === 'player' && wide.matches ? null : state?.sheet || null);
let leaving = null; // going back takes a moment; what's opened meanwhile takes its step afterwards
function leave() { leaving = () => {}; history.back(); }
function step(open) {
  if (leaving) { leaving = () => step(open); return true; }
  saveAddress({ ...history.state, top: scrollY });
  const at = history.state;
  history.pushState({ ...at, ...open, back: at.back ? at.back + 1 : 0 }, '');
  return true;
}
let opener = null; // gets the focus back
function openSheet(name) {
  if (ui.sheet) return;
  opener = document.activeElement;
  step({ sheet: name });
  ui.sheet = name;
  renderSheets();
  (name === 'player' ? els.player : els.sheet).focus({ preventScroll: true });
}
function closeSheet() {
  if (!ui.sheet) return;
  ui.sheet = null;
  renderSheets();
  opener?.focus({ preventScroll: true });
  if (history.state?.sheet) leave();
}
// A singer's songs come in from the right, and going back brings the list in from the left.
function enterList(way = 0) {
  motion.appear(els.head, way * 24);
  motion.enter(els.tracks, way * 24, way ? 0 : 12);
}
function endSearch() {
  els.search.value = '';
  ui.searching = false;
  searchFor('');
  clearTimeout(addressTimer);
}
function showView(view, top = 0, way = 1) {
  Object.assign(ui, view);
  els.search.value = ui.search;
  ui.searching = !!ui.search;
  pendingScrollTop = top || 0;
  showPlaylist();
  render();
  pendingScrollTop = 0;
  scrollTo(0, top);
  enterList(way);
  requestAnimationFrame(() => scrollTo(0, top)); // after the browser restores its own idea of the place
}
// Where the browser's own swipe back has already slid the page over, it stays in place.
window.addEventListener('popstate', (event) => motion.still(event.hasUAVisualTransition, wentBack));
function wentBack() {
  clearTimeout(addressTimer);
  const then = leaving;
  leaving = null;
  if (then?.()) return;
  els.menu.close();
  hideTip();
  const at = history.state, searching = !!at?.searching || !!readAddress().search; // an opened link can hold a search
  if (page === (at?.page || 0)) { // the same list, with something opened or closed over it
    ui.sheet = sheetIn(at);
    if (ui.searching && !searching) endSearch();
    else if (searching && !ui.searching) { ui.search = els.search.value = readAddress().search; ui.searching = true; }
    render();
    saveAddress();
    return;
  }
  const way = (at?.page || 0) > page ? 1 : -1;
  page = at?.page || 0;
  showView({ ...readAddress(), sheet: sheetIn(at) }, at?.top, way);
  if (searching && !ui.searching) { ui.searching = true; renderHead(); }
}

// ---------- Actions ----------
const byId = (id) => trackById.get(id);
const actions = {
  more(el) { const t = byId(el.dataset.id); if (t) openMenu(t); },
  closeMenu() { els.menu.close(); },
  playNext(el) { enqueue(el.dataset.id, true); },
  addToQueue(el) { enqueue(el.dataset.id, false); },
  dequeue(el) { player.dequeue(el.dataset.id); },
  queue() { ui.queueOpen = !ui.queueOpen; renderSheets(); },
  moreQueue() { ui.queueShown += 50; renderSheets(); },
  singer(el) {
    const name = el.dataset.singer;
    els.menu.close();
    if (ui.singer && lib.sameSinger(ui.singer, name)) { closeSheet(); return; }
    const at = history.state;
    const next = { page: (at?.page || 0) + 1, back: at?.sheet ? at.back || 1 : (at?.back || 0) + 1 };
    if (!at?.sheet) saveAddress({ ...at, top: scrollY }); // the place in the list to come back to
    ui.sheet = null;
    showView({ singer: name, search: '', filter: 'all' });
    if (at?.sheet) saveAddress(next); // instead of the player, so going back doesn't open it again
    else history.pushState(next, '', address());
    page = next.page;
  },
  closeSinger() {
    if (history.state?.back) { history.go(-history.state.back); return; }
    showView({ singer: null, search: '', filter: 'all' }, 0, -1); // opened from a link: there's no list to go back to
    saveAddress();
  },
  openPlaylists() { openPlaylists(); },
  playlist(el) {
    els.menu.close();
    if (el.dataset.id === shownPlaylist()?.id) return;
    ui.playlist = el.dataset.id;
    store.set('playlist', ui.playlist);
    ui.filter = 'all'; // the other playlist may not have the chosen filter
    showPlaylist();
    render();
    scrollTo(0, 0);
    enterList();
    saveAddress();
  },
  play(el) {
    const t = byId(el.dataset.id);
    if (!t) return;
    if (player.current()?.id === t.id && !player.state.problem) { actions.toggle(); return; }
    const ids = visible().list.map((x) => x.id);
    withDrive(t, () => player.playList(ids, t.id));
  },
  favorite(el) {
    els.menu.close();
    const t = byId(el.dataset.id);
    if (t) sync.favorite(t, !sync.heard().get(t.name)?.favorite);
  },
  openFilters() { openFilters(); },
  filter(el) { choose(el); ui.filter = el.dataset.key; renderView(); saveAddress(); },
  sort(el) { choose(el); if (ui.sort === el.dataset.key) return; ui.sort = el.dataset.key; store.set('sort', ui.sort); renderView({ plain: true }); motion.enter(els.tracks); saveAddress(); },
  openSearch() { step({ searching: true }); ui.searching = true; renderHead(); els.search.focus(); }, // inside the tap, so the keyboard opens
  closeSearch() { endSearch(); els.searchBtn.focus(); if (history.state?.searching) leave(); else saveAddress(); },
  playAll() { const ids = visible().list.map((t) => t.id); withDrive(byId(ids[0]), () => player.playList(ids, ids[0], { shuffle: false })); },
  shuffleAll() {
    const ids = visible().list.map((t) => t.id);
    const first = ids[Math.floor(Math.random() * ids.length)];
    withDrive(byId(first), () => player.playList(ids, first, { shuffle: true }));
  },
  toggle() { if (player.state.playing) player.toggle(false); else withDrive(player.current(), () => player.toggle(true)); },
  next() { withDrive(player.peek(1), () => go(1, () => player.next())); },
  previous() { if (player.audio.currentTime > 3) player.previous(); else withDrive(player.peek(-1), () => go(-1, () => player.previous())); },
  shuffle() { player.setShuffle(!player.state.shuffle); },
  repeat() { player.cycleRepeat(); },
  jump(el) { const t = byId(el.dataset.id); withDrive(t, () => go(1, () => player.jump(el.dataset.id))); },
  openPlayer() { ui.queueOpen = false; openSheet('player'); renderTime(); },
  openSettings() { openSheet('settings'); },
  openFolders() { els.menu.close(); withDrive(null, () => openSheet('folders')); },
  tickFolder(el) { tickFolder(el.dataset.id, el.checked); },
  moreFolders() { foldersEls.cap += 50; renderSheets(); },
  findFolders() { findFolders(); },
  closeSheet() { closeSheet(); },
  signIn() { fail(null); withDrive(null, () => render(), 'account'); },
  signOut() { clearDownloadQueue(); abortDownloads(() => true); drive.signOut(); log('Signed out'); render(); },
  dismiss() { fail(null); renderBanners(); },
  async reload() {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
      if (reg?.waiting) {
        const changed = new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        await Promise.race([changed, new Promise((r) => setTimeout(r, 1500))]);
      }
    }
    location.reload();
  },
  refresh() { withDrive(null, () => refresh(), ui.sheet === 'settings' ? 'reload' : null); },
  keep(el) { ui.keep = el.checked; store.set('keep', ui.keep); },
  downloadList() {
    const list = visible().list;
    if (els.download.dataset.state === 'busy') { stopDownloads(list); return; }
    if (els.download.dataset.state !== 'done') { withDrive(null, () => download(list)); return; }
    offered = list;
    const bytes = list.reduce((sum, t) => sum + t.bytes, 0);
    showMenu('Downloads', `<button data-action="removeList">${icon.remove}<span>Remove downloads${bytes >= 1024 ? ` (${lib.megabytes(bytes)})` : ''}</span></button>`);
  },
  removeList() { els.menu.close(); removeDownloads(offered); },
  download(el) { els.menu.close(); const t = byId(el.dataset.id); if (t) withDrive(null, () => download([t])); },
  stopDownload(el) { els.menu.close(); const t = byId(el.dataset.id); if (t) stopDownloads([t]); },
  removeDownload(el) { els.menu.close(); const t = byId(el.dataset.id); if (t) removeDownloads([t]); },
  undo() { undo?.run(); hideToast(); },
  copyLog() {
    Promise.resolve(navigator.clipboard?.writeText(diag.text()) ?? Promise.reject())
      .then(() => toast('Log copied'), () => toast('Couldn’t copy the log'));
  },
};

// ---------- Downloads ----------
// A playlist downloaded as a whole stays that way: songs new to it download when the list loads.
// Songs of it that were removed or stopped by themselves are left out until they're asked for.
const wholeLists = new Set(store.get('wholeLists', [])); // folder ids
const leftOut = new Set(store.get('leftOut', []));       // song ids
const removing = new Set(store.get('removing', []));     // ids of removed songs that Undo can still bring back
let removingAll = false;  // nothing listed is left, so songs that aren't listed any more go too
const deleting = new Set(); // ids of the ones being deleted right now
const saving = new Set();   // ids of songs that are being saved because they play
let inUse = null;     // a removed song that was playing, so its file goes once another one plays
let offered = [];     // the songs the menu offers to remove
let queued = [];           // { id, asked, tries }, where `asked` means a problem with it is worth a message
const queuedIds = new Set(); // O(1) membership companion for `queued`
const downloading = new Map(); // id → AbortController for active batch download workers
const DOWNLOAD_CONCURRENCY = 2;
function saveDownloads() {
  store.set('wholeLists', [...wholeLists]);
  store.set('leftOut', [...leftOut]);
  store.set('removing', [...removing]);
}
const isQueued = (id) => queuedIds.has(id);
function clearDownloadQueue() { queued = []; queuedIds.clear(); }
function removeFromDownloadQueue(pred) {
  queued = queued.filter((q) => {
    if (!pred(q.id)) return true;
    queuedIds.delete(q.id);
    return false;
  });
}
function abortDownloads(pred) {
  for (const [id, controller] of [...downloading]) {
    if (pred(id)) controller.abort();
  }
}

function kept(id) {
  ui.offline.add(id);
  if (removing.delete(id)) saveDownloads();
  offlineGen++;
}
// Saves a song's file, unless by the time it's written it isn't wanted any more.
async function save(t, blob, wanted) {
  const still = () => wanted() && trackById.get(t.id)?.modified === t.modified;
  if (!still()) return;
  await offline.keepSong(t, blob);
  if (still()) kept(t.id);
  else if (!ui.offline.has(t.id) && !removing.has(t.id)) await offline.forgetSongs((id) => id === t.id && !ui.offline.has(id));
}
async function findKept() {
  let gen, gone, ids;
  do { // again if a song came or went meanwhile
    gen = offlineGen;
    gone = [...removing, ...deleting];
    ids = await offline.songs(allTracks);
  } while (gen !== offlineGen);
  for (const id of gone) ids.delete(id);
  ui.offline = ids;
  offlineGen++;
}

function download(list) {
  if (navigator.onLine === false) { toast('No connection'); return; }
  const ids = new Set(list.map((t) => t.id));
  for (const l of ui.lists) {
    const songs = inPlaylist(l.id);
    if (songs.length && songs.every((t) => ids.has(t.id))) wholeLists.add(l.id);
  }
  for (const id of ids) {
    leftOut.delete(id);
    if (removing.has(id)) kept(id); // it's still here
  }
  saveDownloads();
  fail(null);
  offline.persist();
  queue(list, true);
  render();
}
function queue(list, asked) {
  for (const t of list) {
    if (ui.offline.has(t.id) || queuedIds.has(t.id)) continue;
    queuedIds.add(t.id);
    queued.push({ id: t.id, asked });
  }
  runDownloads();
}
function downloadNew() {
  for (const id of wholeLists) queue(inPlaylist(id).filter((t) => !leftOut.has(t.id)), false);
}
let activeWorkers = 0;
async function downloadWorker() {
  activeWorkers++;
  try {
    while (queued.length && drive.authed() && navigator.onLine !== false && !player.state.loading) {
      const next = queued.find((q) => !downloading.has(q.id));
      if (!next) break;
      const { id, asked } = next, t = byId(id);
      if (t && !ui.offline.has(id)) {
        const controller = new AbortController(), { signal } = controller;
        downloading.set(id, controller);
        try {
          await save(t, await fetchAudio(t, signal), () => !signal.aborted);
          if (signal.aborted) continue;
        } catch (error) {
          if (error.name === 'AbortError') continue;
          if (error instanceof SignInNeeded || navigator.onLine === false) break;
          const full = error.name === 'QuotaExceededError';
          if (!full && !error.status && (next.tries = (next.tries || 0) + 1) < 3) { // the connection dropped: again later
            await new Promise((resolve) => {
              if (signal.aborted) { resolve(); return; }
              const timer = setTimeout(resolve, 1000);
              signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            // Check object identity + active signal so cancelling and re-queuing never creates duplicates.
            if (!signal.aborted && queued.includes(next)) {
              queued = [...queued.filter((q) => q !== next), next];
            }
            continue;
          }
          log(`Couldn’t download “${t.title}”: ${error.message}`);
          if (asked) fail(`Couldn’t download “${t.title}”: ${error.message}`);
          if (full) clearDownloadQueue(); // the others won't fit either
        } finally {
          if (downloading.get(id) === controller) downloading.delete(id);
        }
      }
      removeFromDownloadQueue((qid) => qid === id);
      render();
    }
  } finally {
    activeWorkers--;
    render();
  }
}
function runDownloads() {
  if (!queued.length || !drive.authed() || navigator.onLine === false || player.state.loading) return;
  // Count only eligible items not currently downloading so a duplicate/busy ID can never spin workers.
  const eligible = queued.filter((q) => !downloading.has(q.id)).length;
  const toStart = Math.min(DOWNLOAD_CONCURRENCY - activeWorkers, eligible);
  for (let i = 0; i < toStart; i++) downloadWorker();
}

// Leaves songs out of the playlists that stay downloaded, or ends that if it's all of one.
function leaveOut(ids) {
  for (const id of ids) saving.delete(id);
  for (const list of [...wholeLists]) {
    const songs = inPlaylist(list), rest = songs.some((t) => !ids.has(t.id) && (ui.offline.has(t.id) || isQueued(t.id)));
    if (!rest) wholeLists.delete(list);
    for (const t of songs) if (!rest) leftOut.delete(t.id); else if (ids.has(t.id) && !ui.offline.has(t.id)) leftOut.add(t.id);
  }
  saveDownloads();
}
function stopDownloads(list) {
  const ids = new Set(list.map((t) => t.id));
  removeFromDownloadQueue((id) => ids.has(id));
  leaveOut(ids);
  abortDownloads((id) => ids.has(id));
  render();
}
// The files stay until the message with Undo is gone.
function removeDownloads(list) {
  hideToast();
  const ids = new Set(list.map((t) => t.id).filter((id) => ui.offline.has(id)));
  const whole = [...wholeLists], out = [...leftOut];
  for (const id of ids) { ui.offline.delete(id); removing.add(id); }
  removeFromDownloadQueue((id) => ids.has(id));
  abortDownloads((id) => ids.has(id));
  offlineGen++;
  removingAll = !ui.offline.size && !queued.length;
  leaveOut(ids);
  render();
  // Undo takes back only what changed here, as other downloads can change meanwhile.
  const ended = whole.filter((id) => !wholeLists.has(id)), added = [...leftOut].filter((id) => !out.includes(id)), dropped = out.filter((id) => !leftOut.has(id));
  const run = () => {
    for (const id of ended) if (ui.lists.some((l) => l.id === id)) wholeLists.add(id);
    for (const id of added) leftOut.delete(id);
    for (const id of dropped) if (wholeLists.has(byId(id)?.list) && !ui.offline.has(id) && !isQueued(id)) leftOut.add(id);
    for (const id of ids) if (removing.has(id) && byId(id)) kept(id);
    removingAll = false;
    saveDownloads();
    render();
  };
  undo = { text: ids.size > 1 ? 'Downloads removed' : 'Download removed', run, left: 8000, since: 0 };
  offerUndo();
}
async function deleteRemoved() {
  if (!removing.size) return;
  const now = player.current()?.id, ids = new Set(removing), all = removingAll;
  inUse = ids.delete(now) ? now : null;
  removingAll = false;
  try {
    await offline.forgetSongs((id) => {
      if (ids.has(id) && removing.delete(id)) deleting.add(id); // from here on, asking for it again downloads it again
      return deleting.has(id) || (all && !trackById.has(id));
    });
    for (const id of ids) removing.delete(id); // those without a file
    saveDownloads();
  } catch (error) { log(`Couldn’t remove downloads: ${error.message}`); }
  for (const id of ids) deleting.delete(id);
}

swipePlayer(els.player, {
  active: playerShown,
  closable: () => ui.sheet === 'player',
  next: () => withDrive(player.peek(1), () => go(1, () => player.next('swipe'))),
  previous: () => withDrive(player.peek(-1), () => go(-1, () => player.previous('swipe', { skip: true }))),
  close: () => { if (ui.sheet === 'player') closeSheet(); },
});
reorder(els.player, {
  start: () => { ui.sorting = true; },
  end: () => { ui.sorting = false; renderSheets(); },
  move: (id, anchor) => player.moveAfter(id, anchor),
});
pullDown(els.main, {
  active: () => !ui.sheet && !els.menu.open && !ui.refreshing && !!tracks.length,
  pulled: () => withDrive(null, () => { ui.pulled = true; refresh(); }),
});
motion.slideMenu(els.menu, () => wide.matches);
els.menu.addEventListener('click', (event) => { if (event.target === els.menu) els.menu.close(); }); // a tap outside it

document.addEventListener('click', (event) => {
  const tip = event.target.closest('[data-tip]');
  if (tip) { showTip(tip); return; }
  hideTip();
  const el = event.target.closest('[data-action]');
  if (!el || el.tagName === 'INPUT') return;
  event.preventDefault();
  actions[el.dataset.action]?.(el);
});
document.addEventListener('change', (event) => {
  const el = event.target.closest('input[data-action]');
  if (el) actions[el.dataset.action]?.(el);
});
function renderView(how) { const v = visible(); renderHead(v); renderList(v, how); }
function searchFor(text) {
  ui.search = text;
  renderView();
  clearTimeout(addressTimer);
  addressTimer = setTimeout(saveAddress, 300); // Safari limits how often a page may change its address
}
els.search.value = ui.search;
ui.searching = !!ui.search;
ui.sheet = sheetIn(history.state); // after a reload
els.search.addEventListener('input', (e) => searchFor(e.target.value));
els.search.addEventListener('keydown', (e) => { if (e.key === 'Escape') actions.closeSearch(); });
els.playAll.innerHTML = `${icon.play}<span>Play</span>`;
els.shuffleAll.innerHTML = `${icon.shuffle}<span>Shuffle</span>`;
els.settingsBtn.innerHTML = icon.settings;
els.singerBack.innerHTML = icon.back;
els.searchBtn.innerHTML = icon.search;
els.filterBtn.innerHTML = icon.filter;
$('searchClose').innerHTML = icon.close;
els.barNext.innerHTML = icon.next;
document.querySelector('.search-icon').innerHTML = icon.search;
document.addEventListener('keydown', (e) => {
  if (els.menu.open) return; // it closes itself
  if (e.key === 'Escape' && tipFor) { hideTip(); return; }
  if (e.key === 'Escape' && ui.sheet) closeSheet();
  if (e.key === ' ' && [document.body, els.player, els.sheet].includes(e.target)) { e.preventDefault(); actions.toggle(); }
});

// ---------- Life cycle ----------
let versionCheck = null;
function stageWithSw(version) {
  return new Promise((resolve) => {
    const sw = navigator.serviceWorker?.controller;
    if (!sw) { resolve(true); return; }
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 15_000);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(!!e.data?.ok); };
    sw.postMessage({ type: 'STAGE', version }, [channel.port2]);
  });
}
function waitForSwInstall(reg) {
  const sw = reg.installing || reg.waiting;
  if (!sw) return Promise.resolve(false);
  if (sw.state === 'activated' || sw.state === 'installed') return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15_000);
    const onState = () => {
      if (sw.state === 'activated' || sw.state === 'installed') { clearTimeout(timer); sw.removeEventListener('statechange', onState); resolve(true); }
      else if (sw.state === 'redundant') { clearTimeout(timer); sw.removeEventListener('statechange', onState); resolve(false); }
    };
    sw.addEventListener('statechange', onState);
  });
}
async function checkVersion() {
  if (ui.update || versionCheck) return;
  versionCheck = (async () => {
    const live = await (await fetch(`js/version.js?check=${Date.now()}`, { cache: 'no-store' })).text();
    const n = Number(/VERSION\s*=\s*(\d+)/.exec(live)?.[1]);
    if (!(n > VERSION)) return;
    let ready = true;
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update().catch(() => {});
      if (reg?.installing || reg?.waiting) ready = await waitForSwInstall(reg);
      else ready = await stageWithSw(n);
    }
    if (ready && !ui.update) {
      ui.update = true;
      log(`Version ${n} is available (running ${VERSION})`);
      renderBanners();
    }
  })().catch(() => {}).finally(() => { versionCheck = null; });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  checkVersion();
  if (drive.authed() && Date.now() - ui.refreshedAt > 5 * 60_000) refresh();
  sync.push();
  render();
});
window.addEventListener('online', () => { renderBanners(); runDownloads(); });
window.addEventListener('offline', renderBanners);
setInterval(() => {
  if (document.hidden) return;
  const now = drive.authed();
  const authChanged = now !== wasAuthed;
  if (wasAuthed && !now) log('Google sign-in ran out');
  wasAuthed = now;
  if (authChanged || ui.sheet === 'settings') render();
}, 30_000);

window.listenGoogleLoaded = () => { if (drive.init()) render(); };
if (window.google?.accounts?.oauth2) window.listenGoogleLoaded();
if ('serviceWorker' in navigator && !demo) navigator.serviceWorker.register('sw.js').catch(() => {});

log(`Opened Listen version ${VERSION}${navigator.standalone ? ' from the Home Screen' : ''}`);
wasAuthed = drive.authed();
build({ silent: true });
if (ui.lists.length) saveAddress();
deleteRemoved(); // what was waiting for Undo when the page closed
findKept().then(() => {
  render();
  const cur = player.current();
  if (cur && ui.offline.has(cur.id)) player.warm(cur);
});
render();
motion.begin(); // from here on, changes show as movement
if (drive.authed()) refresh();
checkVersion();
