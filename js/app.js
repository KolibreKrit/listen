// The page: renders the library, the player bar and the two sheets (player, settings), and wires
// taps to the modules. Everything that touches Drive goes through `drive`; everything that
// decides what to show is in library.js.
import { store } from './store.js';
import { createDrive, SignInNeeded } from './drive.js';
import { createSync } from './sync.js';
import { createPlayer } from './player.js';
import { createLog } from './log.js';
import { offline } from './offline.js';
import { icon } from './icons.js';
import { swipePlayer, reorder, pullDown } from './gestures.js';
import { VERSION } from './version.js';
import * as lib from './library.js';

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
  const sort = q.get('sort'), playlist = q.get('playlist');
  return {
    search: q.get('search') || '',
    filter: q.get('show') || 'all',
    sort: lib.SORTS.some(([key]) => key === sort) ? sort : store.get('sort', 'saved'),
    playlist: playlist === 'main' || playlist === 'other' ? playlist : store.get('playlist', 'main'),
    singer: q.get('singer'), // the singer whose songs are showing, instead of a playlist
  };
}
function address() {
  const url = new URL(location.href);
  const put = (key, value) => { if (value) url.searchParams.set(key, value); else url.searchParams.delete(key); };
  put('singer', ui.singer);
  put('playlist', !ui.singer && ui.playlist === 'other' && 'other');
  put('show', ui.filter !== 'all' && ui.filter);
  put('sort', ui.sort !== 'saved' && ui.sort);
  put('search', ui.search.trim());
  return url.href.replace(/([?&]demo)=(?=[&#]|$)/, '$1');
}
let addressTimer = null;
function saveAddress(state = history.state) {
  clearTimeout(addressTimer);
  history.replaceState(state, '', address());
}

const ui = {
  ...readAddress(),
  sheet: null,                       // 'player' | 'settings' | null
  folder: store.get('folder', null), // { id, name }
  files: store.get('files', []),
  otherFolder: store.get('otherFolder', null), // { id, name, from }, where `from` is the setting it came from
  otherFiles: store.get('otherFiles', []),
  sorting: false,                          // a song in the queue is being dragged
  refreshing: false,
  pulled: false,                     // the reload came from pulling the list down
  refreshedAt: 0,
  error: null,
  errorAt: null,                     // the part of Settings it belongs to: 'account' | 'folder' | 'downloads' | null
  offline: new Set(),
  keep: store.get('keep', true),
  downloading: null,                 // { key, done, total, stop }
  update: false,
  seeking: false,
  queueOpen: false,                  // the player shows the queue instead of the picture
  queueShown: 0,                     // how many songs of it
};
const otherSongs = demo ? 'Demo music' : config.otherSongs;
let allTracks = [];  // every song, so the queue can keep playing one playlist while the other shows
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
    if (!ui.refreshedAt || !allTracks.length) refresh(); else { sync.push(); diag.save(); }
  }
  if (kind === 'expired') log('Google sign-in ran out (Drive said 401)');
  render();
}

// ---------- Pictures ----------
const pictureUrls = new Map(); // singer → object URL | 'loading' | 'none'
const initialsCache = new Map(); // singer → initials HTML
let picFlushScheduled = false;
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
  const known = pictureUrls.get(singer);
  if (known) return known.startsWith('blob:') ? known : null;
  const file = sync.picture(singer);
  if (!file) return null;
  pictureUrls.set(singer, 'loading');
  (async () => {
    let blob = await offline.picture(file.id, file.modified);
    if (!blob && drive.authed()) { blob = await drive.download(file.id); await offline.keepPicture(file.id, file.modified, blob).catch(() => {}); }
    if (!blob) { pictureUrls.delete(singer); return; }
    pictureUrls.set(singer, URL.createObjectURL(blob));
    flushPictures();
  })().catch(() => pictureUrls.set(singer, 'none'));
  return null;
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
function artItems(track) {
  const singers = track.singers.length ? track.singers.slice(0, 3) : [track.title];
  return singers.map((s) => {
    const url = picture(s);
    return url ? `<img src="${esc(url)}" alt="" decoding="async">` : initials(s);
  }).join('');
}
function art(track) {
  return `<span class="art" aria-hidden="true">${artItems(track)}</span>`;
}

// ---------- Player ----------
async function source(track, signal) {
  const kept = await offline.song(track);
  if (kept) return kept;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const started = performance.now();
  const blob = await drive.download(track.id, signal);
  log(`Downloaded “${track.title}”: ${lib.megabytes(blob.size)} in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  if (ui.keep && offline.usable) {
    offline.keepSong(track, blob).then(() => { ui.offline.add(track.id); offlineGen++; render(); })
      .catch((error) => log(`Couldn't keep “${track.title}” on this device: ${error.message}`));
  }
  return blob;
}
const player = createPlayer({
  source,
  log,
  onChange: (what) => {
    if (what === 'time') renderTime();
    else render();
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
  const mainIds = new Set(ui.files.map((f) => f.id)); // right after a folder change, the old list can still hold some
  allTracks = [...ui.files, ...(otherSongs ? ui.otherFiles.filter((f) => !mainIds.has(f.id)) : [])].map((f) => lib.makeTrack(f, extras[f.path || f.name]));
  trackById = new Map(allTracks.map((t) => [t.id, t]));
  showPlaylist();
  rowPool.clear();
  renderedIds = null; // the rows on screen are out of date, even if the new list is empty
  prevCurrentId = null;
  player.setTracks(allTracks, { silent });
}

const inPlaylist = (key) => allTracks.filter((t) => t.other === (key === 'other'));
const shownPlaylist = () => (tracks[0]?.other ? 'other' : 'main');
const playlistName = (key) => (key === 'other' ? 'Other songs' : ui.folder?.name || 'Your folder');
function showPlaylist() {
  if (ui.singer) {
    tracks = allTracks.filter((t) => t.people.some((p) => lib.sameSinger(p, ui.singer)));
    tracksGen++;
    if (tracks.length || !allTracks.length) return;
    ui.singer = null; // their last song is gone
    saveAddress();
  }
  const others = inPlaylist('other');
  tracks = ui.playlist === 'other' && others.length ? others : inPlaylist('main');
  tracksGen++;
}

// Everything in the "other songs" folder that isn't in the main one. A problem here leaves the
// main playlist and the songs already known alone.
async function loadOthers() {
  if (!otherSongs) return;
  try {
    if (ui.otherFolder?.from !== otherSongs) {
      ui.otherFolder = { ...(await drive.findFolder(otherSongs)), from: otherSongs };
      store.set('otherFolder', ui.otherFolder);
    }
    const files = lib.withoutSpareWavs(await drive.listTree(ui.otherFolder, ui.folder.id));
    ui.otherFiles = files.map(({ id, name, size, modifiedTime, mimeType, path, folder }) => ({ id, name, size, modifiedTime, mimeType, path, folder }));
    store.set('otherFiles', ui.otherFiles);
  } catch (error) {
    if (error instanceof SignInNeeded) throw error;
    ui.otherFolder = null; // look it up again next time
    store.set('otherFolder', null);
    fail(`Couldn’t load ${playlistName('other')}: ${error.message}`);
    log(ui.error);
  }
}

async function refresh() {
  if (ui.refreshing) return;
  if (!drive.authed()) { render(); return; }
  const at = ui.sheet === 'settings' ? 'folder' : null; // where a problem shows
  ui.refreshing = true; fail(null); render();
  try {
    if (!ui.folder) {
      const first = demo ? 'Demo songs' : config.folder;
      if (!first) { ui.refreshing = false; render(); return; }
      ui.folder = await drive.findFolder(first);
      store.set('folder', ui.folder);
    }
    const [files] = await Promise.all([drive.listAudio(ui.folder.id), loadOthers(), sync.pull().catch((error) => log(`Couldn't read the ${appFolderName} folder: ${error.message}`))]);
    ui.files = files.map(({ id, name, size, modifiedTime, mimeType }) => ({ id, name, size, modifiedTime, mimeType }));
    store.set('files', ui.files);
    ui.refreshedAt = Date.now();
    build({ silent: true });
    ui.offline = await offline.songs(allTracks);
    offlineGen++;
    log(`Loaded ${ui.files.length} songs from “${ui.folder.name}”${ui.otherFiles.length && ui.otherFolder ? ` and ${ui.otherFiles.length} others from “${ui.otherFolder.name}”` : ''}`);
  } catch (error) {
    if (!(error instanceof SignInNeeded)) {
      fail(error.status === 404 ? `The folder “${ui.folder?.name}” no longer exists. Choose another in Settings.` : `Couldn’t load your music: ${error.message}`, at);
      log(ui.error);
    }
  } finally {
    ui.refreshing = false;
    ui.pulled = false;
    render();
  }
}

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
  if (onlyHeardChanged && ui.filter !== 'favorites' && ui.sort !== 'plays' && ui.sort !== 'played') {
    list = visCache.list;
  } else if (onlyOfflineChanged && ui.filter !== 'downloaded') {
    list = visCache.list;
  } else {
    const filtered = chosen.key === 'all' ? tracks : tracks.filter(chosen.test);
    list = lib.sort(lib.search(filtered, ui.search), ui.sort, heard);
  }
  visCache = { tracksGen, offlineGen, heardGen, search: ui.search, filter: ui.filter, sort: ui.sort, all, chosen, list };
  return visCache;
}

// ---------- Rendering ----------
// Redraws a container without losing what the listener is typing in it.
function redraw(container, html) {
  const values = Object.fromEntries([...container.querySelectorAll('input[name]')].map((i) => [i.name, i.value]));
  const focused = container.contains(document.activeElement) ? document.activeElement.name : null;
  container.innerHTML = html;
  for (const input of container.querySelectorAll('input[name]')) if (values[input.name]) input.value = values[input.name];
  if (focused) container.querySelector(`input[name="${focused}"]`)?.focus();
}
function render() {
  const view = visible();
  renderBanners();
  renderStart();
  renderHead(view);
  renderList(view);
  renderBar();
  renderSheets();
  renderTime();
}

let lastEmptyDisabled = null, lastHeadSig = null;
function renderHead(view = visible()) {
  const empty = !view.list.length;
  if (empty !== lastEmptyDisabled) {
    els.playAll.disabled = empty;
    els.shuffleAll.disabled = empty;
    lastEmptyDisabled = empty;
  }
  els.main.classList.toggle('reloading', ui.refreshing && ui.pulled);

  const name = ui.singer;
  const bare = els.controls.hidden; // nothing to search or filter
  const several = allTracks.some((t) => t.other);
  const playlist = several || (ui.folder && !bare) ? playlistName(shownPlaylist()) : 'Listen';
  const sig = [name, bare, several, playlist, ui.searching, tracksGen, picGen].join('\0');
  if (sig === lastHeadSig) return;
  lastHeadSig = sig;
  els.head.hidden = ui.searching && !bare;
  els.searchHead.hidden = !els.head.hidden;
  els.singerBack.hidden = els.singerArt.hidden = !name;
  els.settingsBtn.hidden = !!name;
  els.searchBtn.hidden = els.filterBtn.hidden = bare;
  if (name) {
    const voices = [...new Set(tracks.flatMap((t) => t.singers).filter((v) => lib.sameSinger(lib.singerName(v), name)))];
    els.singerArt.innerHTML = art({ singers: [voices.find((v) => picture(v)) || voices[0] || name], title: name });
    els.title.textContent = name;
  } else if (several) {
    els.title.innerHTML = `<button data-action="openPlaylists" aria-haspopup="dialog"><span>${esc(playlist)}</span>${icon.down}</button>`;
  } else els.title.textContent = playlist;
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
  els.banners.innerHTML = html;
}

// ---------- Before there are songs ----------
const googleButton = `<button class="google" data-action="signIn">${icon.google}Sign in with Google</button>`;
const folderForm = (button) => `<form data-form="folder" class="row"><input name="folder" aria-label="Google Drive folder name or link" placeholder="Google Drive folder name or link" autocomplete="off">${button}</form>`;
els.loading.innerHTML = '<li class="track"><span class="track-main"><span class="lead"></span><span class="art"></span><span class="copy"><i></i><i></i></span></span></li>'.repeat(8);

function startHtml() {
  if (!drive.configured) return '<p>Google sign-in isn’t set up for this copy of Listen.</p><a class="button primary" href="https://github.com/KolibreKrit/listen#run-your-own-copy" target="_blank" rel="noopener">Set up Google sign-in</a>';
  if (!drive.authed() && !allTracks.length) return googleButton;
  if (drive.authed() && !ui.folder) return folderForm('<button class="primary">Open folder</button>');
  if (drive.authed() && !ui.refreshedAt) return '<button class="primary" data-action="refresh">Reload songs</button>'; // a banner says what went wrong
  return `<p>No songs in “${esc(playlistName('main'))}”</p><button class="primary" data-action="openSettings">Choose another folder</button>`;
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
  redraw(els.start, html);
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

// What a tap on the row does.
function leadHtml(current, playing, loading) {
  if (current && loading) return '<span class="spinner"></span>';
  return current && playing ? icon.pause : icon.play;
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
      <span class="fav"${fav ? '' : ' hidden'}>${icon.starFilled}</span>
    </button>
    <button class="icon more" data-action="more" data-id="${t.id}" aria-haspopup="dialog" aria-label="More for ${esc(t.title)}">${icon.more}</button>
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
  if (lead !== leadHtml(row.current, row.playing, row.loading)) row.leadEl.innerHTML = lead;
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
function renderList(view = visible()) {
  const { chosen, list } = view;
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
    // Cold initial render: parse all rows in one native innerHTML batch, then index into rowPool.
    els.tracks.innerHTML = list.map((t) =>
      rowHtml(t, nowId === t.id, playing, loading, !!heard.get(t.name)?.favorite, ui.offline.has(t.id))
    ).join('');
    const children = els.tracks.children;
    for (let i = 0; i < list.length; i++) {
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
  } else {
    // Order/filter/search changed: reuse existing <li> nodes from rowPool without re-parsing HTML!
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
    els.bar.hidden = !shown;
    document.body.classList.toggle('with-bar', shown);
    lastBar.shown = shown;
  }
  if (!t) return;
  const p = player.state.problem;
  const meta = p ? p.message : player.state.loading ? 'Loading…' : t.byline;
  const isProblem = !!p;
  if (t.title !== lastBar.title) { els.barTitle.textContent = t.title; lastBar.title = t.title; }
  if (meta !== lastBar.meta) { els.barMeta.textContent = meta; lastBar.meta = meta; }
  if (isProblem !== lastBar.problem) { els.barMeta.classList.toggle('problem', isProblem); lastBar.problem = isProblem; }
  const artKey = `${t.id}:${picGen}`;
  if (artKey !== lastBar.artKey) { els.barArt.innerHTML = art(t); lastBar.artKey = artKey; }
  if (player.state.playing !== lastBar.playing) {
    els.barToggle.innerHTML = player.state.playing ? icon.pause : icon.play;
    els.barToggle.setAttribute('aria-label', player.state.playing ? 'Pause' : 'Play');
    lastBar.playing = player.state.playing;
  }
}

// ---------- Time / Progress ----------
let lastShare = -1, lastAtText = '', lastDurText = '', lastMax = -1;
function renderTime() {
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
// With room for it, the player stays open beside the list and `ui.sheet` is only ever Settings.
const wide = matchMedia('(min-width: 1000px) and (min-height: 481px)');
let playerEls = null;
let settingsEls = null;
const playerShown = () => (wide.matches ? !!player.current() : ui.sheet === 'player');

function renderSheets() {
  if (ui.sheet === 'player' && !player.current()) {
    ui.sheet = null;
    saveAddress({ ...history.state, sheet: null });
  }
  if (playerShown()) renderPlayer(els.player);
  else if (playerEls) { els.player.innerHTML = ''; playerEls = null; }
  if (ui.sheet === 'settings') renderSettings(els.sheet);
  else if (settingsEls) { els.sheet.innerHTML = ''; settingsEls = null; }
  els.player.hidden = !playerEls;
  els.sheet.hidden = !settingsEls;
  document.body.classList.toggle('sheet-open', !!ui.sheet);
  els.main.inert = els.bar.inert = !!ui.sheet;
}
wide.addEventListener('change', () => { if (wide.matches && ui.sheet === 'player') closeSheet(); render(); });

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
  return `<li data-id="${u.id}"><button class="up-main" data-action="jump" data-id="${u.id}" aria-label="Play ${esc(u.title)} by ${esc(u.byline)}"><span class="lead">${icon.play}</span>${art(u)}<span class="copy"><span class="title">${esc(u.title)}</span><span class="meta"><span class="artist">${esc(u.byline)}</span></span></span></button>
    <button class="icon grip" aria-label="Move ${esc(u.title)}: drag, or use the up and down arrow keys">${icon.grip}</button>
    <button class="remove" data-action="dequeue" data-id="${u.id}" aria-label="Remove ${esc(u.title)} from the queue">${icon.close}<span>Remove</span></button></li>`;
}

function renderPlayer(sheet) {
  const t = player.current();
  if (!playerEls) mountPlayer(sheet);

  const p = playerEls, last = p.last;
  const s = player.state;
  const heard = sync.heard().get(t.name);
  const fav = !!heard?.favorite;

  const artKey = `${t.id}:${picGen}`;
  if (last.artKey !== artKey) { p.art.innerHTML = artItems(t); last.artKey = artKey; }

  if (last.queueOpen !== ui.queueOpen) {
    last.queueOpen = ui.queueOpen;
    p.body.classList.toggle('show-queue', ui.queueOpen);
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
    p.toggleBtn.innerHTML = s.loading ? '<span class="spinner"></span>' : s.playing ? icon.pause : icon.play;
    last.toggleState = toggleState;
  }

  if (last.repeat !== s.repeat) {
    p.repeatBtn.setAttribute('aria-pressed', String(s.repeat !== 'off'));
    p.repeatBtn.setAttribute('aria-label', { off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[s.repeat]);
    p.repeatBtn.innerHTML = s.repeat === 'one' ? icon.repeatOne : icon.repeat;
    last.repeat = s.repeat;
  }

  last.trackId = t.id;
  if (ui.sorting) return; // the list under the finger stays as it is until the drop
  const upNext = player.upNext(ui.queueShown);
  const more = player.upNextCount() > upNext.length;
  const upNextKey = `${picGen}|${more}|${upNext.map((u) => u.id).join(',')}`;
  if (last.upNextKey !== upNextKey) {
    last.upNextKey = upNextKey;
    p.queueEmpty.hidden = !!upNext.length;
    p.queueList.innerHTML = upNext.map(upNextRow).join('');
    p.queueMore.hidden = !more;
  }
}

const tipButton = (about) => `<button class="icon tip-button" aria-label="About ${about}">${icon.info}</button>`;
function mountSettings(sheet) {
  sheet.innerHTML = `<div class="sheet-body settings">
    <div class="sheet-head"><h2>Settings</h2><button class="icon" data-action="closeSheet" aria-label="Close settings">${icon.close}</button></div>
    ${drive.configured ? `<section><h3>Google account${tipButton('signing in')}</h3>
      <div class="row set-account"></div>
      <p class="problem" data-at="account" role="alert" hidden></p>
    </section>
    <section><h3>Music folder${tipButton('the music folder')}</h3>
      ${folderForm('<button disabled>Change folder</button>')}
      <div class="stack"><button data-action="refresh">Reload songs</button></div>
      <p class="problem" data-at="folder" role="alert" hidden></p>
    </section>` : ''}
    ${offline.usable ? `<section><h3>Downloads</h3>
      <label class="toggle">Download songs as they play<input type="checkbox" data-action="keep"></label>
      <div class="stack set-downloads"></div>
      <p class="problem" data-at="downloads" role="alert" hidden></p>
    </section>` : ''}
    <section><h3>Troubleshooting</h3>
      <div class="stack"><button data-action="copyLog">Copy log</button></div>
    </section>
    <div class="about"><span>Version ${VERSION}</span><a class="button icon" href="https://github.com/KolibreKrit/listen" target="_blank" rel="noopener" aria-label="Source code on GitHub">${icon.github}</a></div>
  </div>`;
  const [accountTip, folderTip] = sheet.querySelectorAll('.tip-button');
  settingsEls = {
    account: sheet.querySelector('.set-account'),
    folder: sheet.querySelector('input[name="folder"]'),
    folderTip,
    reload: sheet.querySelector('[data-action="refresh"]'),
    keepCheck: sheet.querySelector('input[data-action="keep"]'),
    downloads: sheet.querySelector('.set-downloads'),
    problems: sheet.querySelectorAll('.problem'),
    last: {},
  };
  if (accountTip) accountTip.dataset.tip = 'Google asks you to sign in again every hour. Downloaded songs play without signing in.';
  settingsEls.folder?.addEventListener('input', folderEdited);
}
// Change folder waits for a different folder to change to.
function folderEdited() {
  const input = settingsEls.folder, text = input.value.trim();
  input.form.querySelector('button').disabled = !text || text === ui.folder?.name;
}

function renderSettings(sheet) {
  if (!settingsEls) mountSettings(sheet);
  const s = settingsEls, last = s.last;

  if (drive.configured) {
    const accountHtml = drive.authed()
      ? `${icon.google}<span class="account-name">${esc(store.get('email', null) || 'Signed in')}</span><button data-action="signOut">Sign out</button>`
      : googleButton;
    if (last.accountHtml !== accountHtml) { s.account.innerHTML = accountHtml; last.accountHtml = accountHtml; }

    const folder = ui.folder?.name || '';
    if (last.folder !== folder) { s.folder.value = folder; last.folder = folder; folderEdited(); }
    s.reload.disabled = ui.refreshing || !ui.folder;
    s.reload.textContent = ui.refreshing ? 'Reloading songs' : 'Reload songs';
    s.folderTip.dataset.tip = 'Any Google Drive folder of MP3s works.'
      + (allTracks.some((t) => t.other) && ui.otherFolder ? ` ${playlistName('other')} are the rest of “${ui.otherFolder.name}”.` : '');
  }

  if (offline.usable) {
    s.keepCheck.checked = ui.keep;
    const nowId = player.current()?.id; // removing downloads leaves the song that's on
    const missing = { main: 0, other: 0 };
    let removable = 0;
    for (const t of allTracks) {
      if (!ui.offline.has(t.id)) missing[t.other ? 'other' : 'main'] += t.bytes || 1;
      else if (t.id !== nowId) removable += t.bytes || 1;
    }
    const size = (bytes) => (bytes >= 1024 ? ` (${lib.megabytes(bytes)})` : ''); // Drive didn't say how big
    const d = ui.downloading;
    const downloadsHtml = ['main', 'other'].map((k) => (d?.key === k
      ? `<button data-action="stopDownload">Stop downloading (${d.done} of ${d.total})</button>`
      : missing[k] ? `<button data-action="downloadAll" data-key="${k}"${d ? ' disabled' : ''}>Download ${esc(playlistName(k))}${size(missing[k])}</button>` : '')).join('')
      + (removable ? `<button data-action="forgetAll"${d ? ' disabled' : ''}>Remove downloads${size(removable)}</button>` : '');
    if (last.downloadsHtml !== downloadsHtml) { s.downloads.innerHTML = downloadsHtml; last.downloadsHtml = downloadsHtml; }
  }

  for (const p of s.problems) {
    const text = ui.errorAt === p.dataset.at && ui.error || '';
    if (p.textContent !== text) p.textContent = text;
    p.hidden = !text;
  }
}

// ---------- Song menu, messages and singers ----------
let toastTimer = null;
function toast(text) {
  els.toast.textContent = text;
  els.toast.classList.add('shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('shown'), 2600);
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
document.addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  const button = e.target.closest?.('[data-tip]');
  if (button) showTip(button); else if (tipFor) hideTip();
});
els.sheet.addEventListener('scroll', hideTip, { passive: true });

function showMenu(label, html, close = 'Cancel') {
  els.menu.setAttribute('aria-label', label);
  els.menu.innerHTML = `${html}<button class="menu-cancel" data-action="closeMenu">${close}</button>`;
  els.menu.showModal();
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
    ${people.map((name) => item('singer', icon.singer, `All songs by ${name}`, `data-singer="${esc(name)}"`)).join('')}`);
}
function openPlaylists() {
  const now = shownPlaylist();
  showMenu('Playlist', ['main', 'other'].map((key) => `<button data-action="playlist" data-key="${key}" aria-current="${key === now}"><span>${esc(playlistName(key))}</span>${key === now ? icon.check : ''}</button>`).join(''));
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
function endSearch() {
  els.search.value = '';
  ui.searching = false;
  searchFor('');
  clearTimeout(addressTimer);
}
function showView(view, top = 0) {
  Object.assign(ui, view);
  els.search.value = ui.search;
  ui.searching = !!ui.search;
  showPlaylist();
  render();
  scrollTo(0, top);
  requestAnimationFrame(() => scrollTo(0, top)); // after the browser restores its own idea of the place
}
window.addEventListener('popstate', () => {
  clearTimeout(addressTimer);
  const then = leaving;
  leaving = null;
  if (then?.()) return;
  els.menu.close();
  hideTip();
  const at = history.state, searching = !!at?.searching;
  if (page === (at?.page || 0)) { // the same list, with something opened or closed over it
    ui.sheet = sheetIn(at);
    if (ui.searching && !searching) endSearch();
    else if (searching && !ui.searching) { ui.search = els.search.value = readAddress().search; ui.searching = true; }
    render();
    saveAddress();
    return;
  }
  page = at?.page || 0;
  showView({ ...readAddress(), sheet: sheetIn(at) }, at?.top);
  if (searching && !ui.searching) { ui.searching = true; renderHead(); }
});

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
    showView({ singer: null, search: '', filter: 'all' }); // opened from a link: there's no list to go back to
    saveAddress();
  },
  openPlaylists() { openPlaylists(); },
  playlist(el) {
    els.menu.close();
    if (el.dataset.key === shownPlaylist()) return;
    ui.playlist = el.dataset.key;
    store.set('playlist', ui.playlist);
    ui.filter = 'all'; // the other playlist may not have the chosen filter
    showPlaylist();
    render();
    scrollTo(0, 0);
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
  sort(el) { choose(el); ui.sort = el.dataset.key; store.set('sort', ui.sort); renderView(); saveAddress(); },
  openSearch() { step({ searching: true }); ui.searching = true; renderHead(); els.search.focus(); }, // inside the tap, so the keyboard opens
  closeSearch() { endSearch(); els.searchBtn.focus(); if (history.state?.searching) leave(); else saveAddress(); },
  playAll() { const ids = visible().list.map((t) => t.id); withDrive(byId(ids[0]), () => player.playList(ids, ids[0], { shuffle: false })); },
  shuffleAll() {
    const ids = visible().list.map((t) => t.id);
    const first = ids[Math.floor(Math.random() * ids.length)];
    withDrive(byId(first), () => player.playList(ids, first, { shuffle: true }));
  },
  toggle() { if (player.state.playing) player.toggle(false); else withDrive(player.current(), () => player.toggle(true)); },
  next() { withDrive(player.peek(1), () => player.next()); },
  previous() { withDrive(player.audio.currentTime > 3 ? null : player.peek(-1), () => player.previous()); },
  shuffle() { player.setShuffle(!player.state.shuffle); },
  repeat() { player.cycleRepeat(); },
  jump(el) { const t = byId(el.dataset.id); withDrive(t, () => player.jump(el.dataset.id)); },
  openPlayer() { ui.queueOpen = false; openSheet('player'); renderTime(); },
  openSettings() { openSheet('settings'); },
  closeSheet() { closeSheet(); },
  signIn() { fail(null); withDrive(null, () => render(), 'account'); },
  signOut() { drive.signOut(); log('Signed out'); render(); },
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
  refresh() { withDrive(null, () => refresh()); },
  keep(el) { ui.keep = el.checked; store.set('keep', ui.keep); },
  async forgetAll() {
    const keep = new Set([player.current()?.id].filter(Boolean));
    await offline.forgetSongs(keep);
    ui.offline = await offline.songs(allTracks);
    offlineGen++;
    log('Removed the downloaded songs');
    render();
  },
  downloadAll(el) { const key = el.dataset.key; withDrive(null, () => downloadAll(key), 'downloads'); },
  stopDownload() { ui.downloading?.stop(); },
  copyLog() {
    Promise.resolve(navigator.clipboard?.writeText(diag.text()) ?? Promise.reject())
      .then(() => toast('Log copied'), () => toast('Couldn’t copy the log'));
  },
};

async function downloadAll(key) {
  const missing = inPlaylist(key).filter((t) => !ui.offline.has(t.id));
  let stopped = false;
  let controller = null;
  fail(null);
  ui.downloading = { key, done: 0, total: missing.length, stop: () => { stopped = true; controller?.abort(); } };
  await offline.persist();
  render();
  for (const t of missing) {
    if (stopped) break;
    try {
      controller = new AbortController();
      await offline.keepSong(t, await drive.download(t.id, controller.signal));
      ui.offline.add(t.id);
      offlineGen++;
    } catch (error) {
      if (error.name === 'AbortError') break;
      fail(error instanceof SignInNeeded ? 'Signed out of Google. Sign in and download again.' : `Couldn’t download “${t.title}”: ${error.message}`, 'downloads');
      break;
    } finally {
      controller = null;
    }
    ui.downloading.done += 1;
    render();
  }
  log(`Downloaded ${ui.downloading.done} of ${missing.length} songs`);
  ui.downloading = null;
  render();
}

swipePlayer(els.player, {
  active: playerShown,
  closable: () => ui.sheet === 'player',
  next: () => withDrive(player.peek(1), () => player.next('swipe')),
  previous: () => withDrive(player.peek(-1), () => player.previous('swipe', { skip: true })),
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
document.addEventListener('submit', (event) => {
  const form = event.target.closest('[data-form="folder"]');
  if (!form) return;
  event.preventDefault();
  const text = new FormData(form).get('folder')?.toString().trim();
  if (!text) return;
  fail(null);
  withDrive(null, async () => {
    try {
      ui.folder = await drive.findFolder(text);
      store.set('folder', ui.folder);
      log(`Chose the folder “${ui.folder.name}”`);
      closeSheet();
      ui.refreshedAt = 0;
      await refresh();
    } catch (error) {
      fail(error.message, 'folder');
      render();
    }
  }, 'folder');
});
function renderView() { const v = visible(); renderHead(v); renderList(v); }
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
window.addEventListener('online', renderBanners);
window.addEventListener('offline', renderBanners);
setInterval(() => {
  const now = drive.authed();
  if (wasAuthed && !now) log('Google sign-in ran out');
  wasAuthed = now;
  if (ui.sheet === 'settings' || !now) render();
}, 30_000);

window.listenGoogleLoaded = () => { if (drive.init()) render(); };
if (window.google?.accounts?.oauth2) window.listenGoogleLoaded();
if ('serviceWorker' in navigator && !demo) navigator.serviceWorker.register('sw.js').catch(() => {});

log(`Opened Listen version ${VERSION}${navigator.standalone ? ' from the Home Screen' : ''}`);
wasAuthed = drive.authed();
build({ silent: true });
offline.songs(allTracks).then((ids) => {
  ui.offline = ids;
  offlineGen++;
  render();
  const cur = player.current();
  if (cur && ids.has(cur.id)) player.warm(cur);
});
render();
if (drive.authed()) refresh();
checkVersion();
