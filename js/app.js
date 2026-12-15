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
import { swipePlayer, reorder } from './gestures.js';
import { VERSION } from './version.js';
import * as lib from './library.js';

const config = window.LISTEN_CONFIG || {};
const demo = new URLSearchParams(location.search).has('demo');
const appFolderName = config.appFolder || 'Listen app data';
const diag = createLog();
const log = diag.log;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const timeFmt = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
const dateTimeFmt = new Intl.DateTimeFormat([], { dateStyle: 'short', timeStyle: 'medium' });
const time = (t) => timeFmt.format(t);

const els = {
  subtitle: $('subtitle'),
  playlists: $('playlists'),
  playAll: $('playAll'),
  shuffleAll: $('shuffleAll'),
  refresh: $('refresh'),
  settingsBtn: $('settingsBtn'),
  banners: $('banners'),
  search: $('search'),
  sort: $('sort'),
  chips: $('chips'),
  tracks: $('tracks'),
  empty: $('empty'),
  bar: $('bar'),
  barProgress: $('barProgress'),
  barFaces: $('barFaces'),
  barTitle: $('barTitle'),
  barMeta: $('barMeta'),
  barToggle: $('barToggle'),
  barNext: $('barNext'),
  sheet: $('sheet'),
  mainHead: $('mainHead'),
  singerHead: $('singerHead'),
  singerFace: $('singerFace'),
  singerName: $('singerName'),
  singerCount: $('singerCount'),
  menu: $('menu'),
  toast: $('toast'),
};

const ui = {
  search: '',
  filter: 'all',
  sort: store.get('sort', 'saved'),
  sheet: null,                       // 'player' | 'settings' | null
  folder: store.get('folder', null), // { id, name }
  files: store.get('files', []),
  otherFolder: store.get('otherFolder', null), // { id, name, from }, where `from` is the setting it came from
  otherFiles: store.get('otherFiles', []),
  playlist: store.get('playlist', 'main'), // 'main' | 'other'
  singer: history.state?.singer || null,   // the singer whose songs are showing, instead of a playlist
  sorting: false,                          // a song in Up next is being dragged
  refreshing: false,
  refreshedAt: 0,
  error: null,
  offline: new Set(),
  keep: store.get('keep', true),
  downloading: null,                 // { done, total, stop }
  update: false,
  seeking: false,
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
    ui.error = null;
    if (!ui.refreshedAt || !allTracks.length) refresh(); else { sync.push(); diag.save(); }
  }
  if (kind === 'expired') log('Google sign-in ran out (Drive said 401)');
  render();
}

// ---------- Pictures ----------
const pictureUrls = new Map(); // singer → object URL | 'loading' | 'none'
const initialsCache = new Map(); // singer → precomputed initials face HTML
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
function initialsFace(singer) {
  let html = initialsCache.get(singer);
  if (!html) {
    const letters = singer.replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '♪';
    html = `<span class="face initials" style="--h:${hue(singer)}">${esc(letters)}</span>`;
    initialsCache.set(singer, html);
  }
  return html;
}
function faceItems(track) {
  const singers = track.singers.length ? track.singers.slice(0, 3) : [track.title];
  return singers.map((s) => {
    const url = picture(s);
    return url ? `<img class="face" src="${esc(url)}" alt="" decoding="async">` : initialsFace(s);
  }).join('');
}
function faces(track, size = '') {
  return `<span class="faces ${size}" aria-hidden="true">${faceItems(track)}</span>`;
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
      .catch((error) => log(`Couldn't keep “${track.title}” on this phone: ${error.message}`));
  }
  return blob;
}
const player = createPlayer({
  source,
  log,
  onChange: (what) => {
    if (what === 'time') renderTime();
    else if (what === 'ready') { if (ui.sheet === 'player') renderSheet(); }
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
function withDrive(track, action) {
  if (!needsSignIn(track)) { action(); return; }
  if (!drive.ready()) { ui.error = drive.configured ? 'Google sign-in is still loading. Try again in a moment.' : 'This copy has no Google client ID yet: see the README.'; render(); return; }
  drive.signIn().then(action, (error) => { ui.error = error.message; log(`Sign-in didn't finish: ${error.message}`); render(); });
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
const playlistName = (key) => (key === 'other' ? 'Other songs' : ui.folder?.name || 'Your folder');
function showPlaylist() {
  if (ui.singer) {
    tracks = allTracks.filter((t) => t.people.some((p) => lib.sameSinger(p, ui.singer)));
    tracksGen++;
    if (tracks.length || !allTracks.length) return;
    ui.singer = null; // their last song is gone
    history.replaceState(null, '');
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
    ui.error = `Couldn't load your other songs: ${error.message}`;
    log(ui.error);
  }
}

async function refresh() {
  if (ui.refreshing) return;
  if (!drive.authed()) { render(); return; }
  ui.refreshing = true; ui.error = null; render();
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
      ui.error = error.status === 404 ? `The folder “${ui.folder?.name}” is gone. Choose another in Settings.` : `Couldn't load your music: ${error.message}`;
      log(ui.error);
    }
  } finally {
    ui.refreshing = false;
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
  let favorites = 0, plays = 0;
  for (const t of tracks) {
    const h = heard.get(t.name);
    if (h) {
      if (h.favorite) favorites++;
      if (h.plays) plays += h.plays;
    }
  }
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
  } else if (onlyOfflineChanged && ui.filter !== 'offline') {
    list = visCache.list;
  } else {
    const chosen = all.find((f) => f.key === ui.filter) || all[0];
    const filtered = chosen.key === 'all' ? tracks : tracks.filter(chosen.test);
    list = lib.sort(lib.search(filtered, ui.search), ui.sort, heard);
  }
  visCache = { tracksGen, offlineGen, heardGen, search: ui.search, filter: ui.filter, sort: ui.sort, all, list, favorites, plays };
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
  renderHead(view);
  renderBanners();
  renderPlaylists();
  renderList(view);
  renderBar();
  renderSheet();
  renderTime();
}

let lastSubtitle = '', lastEmptyDisabled = null, lastRefreshing = null;
function renderHead(view = visible()) {
  renderSingerHead(view);
  const subtitle = tracks.length
    ? `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} ${tracks[0].other ? `from ${ui.otherFolder?.name || otherSongs}` : `in ${ui.folder?.name || 'your folder'}`}` +
      (view.favorites ? ` · ${view.favorites} ${view.favorites === 1 ? 'favorite' : 'favorites'}` : '') +
      (view.plays ? ` · ${view.plays} ${view.plays === 1 ? 'play' : 'plays'}` : '')
    : ui.refreshing ? 'Reading your folder…' : 'Your music in Google Drive';
  if (subtitle !== lastSubtitle) { els.subtitle.textContent = subtitle; lastSubtitle = subtitle; }
  const empty = !view.list.length;
  if (empty !== lastEmptyDisabled) {
    els.playAll.disabled = empty;
    els.shuffleAll.disabled = empty;
    lastEmptyDisabled = empty;
  }
  if (ui.refreshing !== lastRefreshing) {
    els.refresh.classList.toggle('spinning', ui.refreshing);
    lastRefreshing = ui.refreshing;
  }
}

let lastSingerSig = null;
function renderSingerHead(view) {
  const name = ui.singer;
  const sig = name ? [name, tracks.length, view.favorites, view.plays, picGen].join('\0') : '';
  if (sig === lastSingerSig) return;
  lastSingerSig = sig;
  els.singerHead.hidden = !name;
  els.mainHead.hidden = !!name;
  if (!name) return;
  const voices = [...new Set(tracks.flatMap((t) => t.singers).filter((v) => lib.sameSinger(lib.singerName(v), name)))];
  els.singerFace.innerHTML = faces({ singers: [voices.find((v) => picture(v)) || voices[0] || name], title: name });
  els.singerName.textContent = name;
  els.singerCount.textContent = `${count(tracks.length, 'song')}${view.favorites ? ` · ${count(view.favorites, 'favorite')}` : ''}${view.plays ? ` · ${count(view.plays, 'play')}` : ''}`;
}
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

let lastPlaylistsSig = null;
function renderPlaylists() {
  const keys = ['main', 'other'];
  const counts = { main: 0, other: 0 };
  for (const t of allTracks) counts[t.other ? 'other' : 'main']++;
  const sig = (ui.singer ? 'singer\n' : '') + keys.map((k) => `${playlistName(k)}\0${counts[k]}`).join('\n');
  if (sig !== lastPlaylistsSig) {
    lastPlaylistsSig = sig;
    els.playlists.hidden = !counts.other || !!ui.singer;
    els.playlists.innerHTML = keys.map((k) => `<button data-action="playlist" data-key="${k}"><span class="name">${esc(playlistName(k))}</span><span class="count">${counts[k]}</span></button>`).join('');
  }
  const shown = tracks[0]?.other ? 'other' : 'main';
  for (const btn of els.playlists.children) {
    const pressed = String(btn.dataset.key === shown);
    if (btn.getAttribute('aria-pressed') !== pressed) btn.setAttribute('aria-pressed', pressed);
  }
}

function banner(tone, text, action = '', label = '') {
  return `<div class="banner" data-tone="${tone}"><span>${text}</span>${action ? `<button class="small" data-action="${action}">${label}</button>` : ''}</div>`;
}
let lastBannersHtml = null;
function renderBanners() {
  const out = [];
  if (ui.update) out.push(banner('info', 'A newer version of Listen is ready.', 'reload', 'Reload'));
  if (!drive.configured) out.push(banner('warn', 'This copy has no Google client ID yet. The README says how to add one.'));
  else if (!drive.authed()) {
    out.push(allTracks.length
      ? banner('info', ui.offline.size ? `Signed out of Google. The ${ui.offline.size} songs on this phone still play.` : 'Signed out of Google.', 'signIn', 'Sign in')
      : banner('info', 'Sign in with Google to load your music from Drive.', 'signIn', 'Sign in with Google'));
  }
  if (navigator.onLine === false) out.push(banner('warn', 'No connection. Songs on this phone still play.'));
  if (ui.error) out.push(banner('warn', esc(ui.error), 'dismiss', 'OK'));
  if (drive.authed() && !ui.folder && !config.folder && !demo && !ui.refreshing)
    out.push(`<div class="banner" data-tone="info"><form data-form="folder" class="folder-form"><span>Which Drive folder holds your music?</span><input name="folder" placeholder="Folder name or link" autocomplete="off"><button class="small">Use folder</button></form></div>`);
  const html = out.join('');
  if (html === lastBannersHtml) return;
  lastBannersHtml = html;
  redraw(els.banners, html);
}

// ---------- Chips & Song List (surgical DOM updates + reusable row pool) ----------
let chipKeysSig = '';
const chipEls = new Map(); // key → { btn, countEl }
function renderChips(all) {
  const shown = all.filter((f) => f.key === 'all' || f.key === ui.filter || f.count);
  const sig = shown.map((f) => `${f.key}\0${f.label}\0${f.tone || ''}`).join('\n');
  if (sig !== chipKeysSig) {
    chipKeysSig = sig;
    chipEls.clear();
    els.chips.innerHTML = shown.map((f) =>
      `<button class="chip" data-action="filter" data-key="${esc(f.key)}" aria-pressed="${f.key === ui.filter}">${f.tone ? `<span class="dot" data-tone="${esc(f.tone)}"></span>` : ''}${f.key === 'favorites' ? icon.starFilled : ''}${esc(f.label)}<span class="count">${f.count}</span></button>`
    ).join('');
    for (const btn of els.chips.children) {
      chipEls.set(btn.dataset.key, { btn, countEl: btn.querySelector('.count'), count: Number(btn.querySelector('.count').textContent), pressed: btn.getAttribute('aria-pressed') === 'true' });
    }
    return;
  }
  for (const f of shown) {
    const entry = chipEls.get(f.key);
    if (!entry) continue;
    const pressed = f.key === ui.filter;
    if (entry.pressed !== pressed) { entry.btn.setAttribute('aria-pressed', String(pressed)); entry.pressed = pressed; }
    if (entry.count !== f.count) { entry.countEl.textContent = String(f.count); entry.count = f.count; }
  }
}

const rowPool = new Map(); // id → row descriptor
let renderedIds = [];
let prevCurrentId = null;
let lastListHeardGen = -1;
let lastListOfflineGen = -1;
let lastListPicGen = -1;
let lastListPlaying = null;
let lastListLoading = null;

function leadHtml(index, current, playing, loading) {
  if (current && loading) return '<span class="spinner"></span>';
  if (current && playing) return '<span class="equalizer"><i></i><i></i><i></i></span>';
  return `<span class="number">${index + 1}</span>`;
}

function rowHtml(t, index, current, playing, loading, fav, kept) {
  return `<li class="track"${current ? ' data-current' : ''}>
    <button class="track-main" data-action="play" data-id="${t.id}" aria-label="${esc(current && playing ? `Pause ${t.title}` : `Play ${t.title} by ${t.byline}`)}">
      <span class="lead">${leadHtml(index, current, playing, loading)}</span>${faces(t)}
      <span class="copy"><span class="title">${esc(t.title)}</span><span class="meta"><span class="artist">${esc(t.byline)}</span>${t.status ? `<span class="status" title="${esc(t.status.detail || '')}"><span class="dot" data-tone="${esc(t.status.tone)}"></span>${esc(t.status.label)}</span>` : ''}</span></span>
    </button>
    ${kept ? `<span class="kept" title="On this phone">${icon.onPhone}</span>` : ''}
    <button class="icon star" data-action="favorite" data-id="${t.id}" aria-pressed="${fav}" aria-label="${fav ? `Remove ${esc(t.title)} from favorites` : `Add ${esc(t.title)} to favorites`}">${fav ? icon.starFilled : icon.star}</button>
    <button class="icon more" data-action="more" data-id="${t.id}" aria-haspopup="dialog" aria-label="More for ${esc(t.title)}">${icon.more}</button>
  </li>`;
}

function indexRow(li, t, index, current, playing, loading, fav, kept) {
  const mainBtn = li.firstElementChild;
  const leadEl = mainBtn.firstElementChild;
  const facesEl = leadEl.nextElementSibling;
  const starBtn = li.lastElementChild.previousElementSibling;
  const keptEl = mainBtn.nextElementSibling === starBtn ? null : mainBtn.nextElementSibling;
  const row = { li, t, mainBtn, leadEl, facesEl, keptEl, starBtn, index, current, playing, loading, fav, kept, picVer: picGen };
  rowPool.set(t.id, row);
  return row;
}

const rowTemplate = document.createElement('template');
function createRow(t, index, current, playing, loading, fav, kept) {
  rowTemplate.innerHTML = rowHtml(t, index, current, playing, loading, fav, kept);
  return indexRow(rowTemplate.content.firstElementChild, t, index, current, playing, loading, fav, kept);
}

function patchRowPlayState(row, index, current, playing, loading) {
  const leadChanged = row.current !== current
    || (current && (row.playing !== playing || row.loading !== loading))
    || row.index !== index;
  if (row.current !== current) {
    if (current) row.li.setAttribute('data-current', '');
    else row.li.removeAttribute('data-current');
  }
  if (leadChanged) {
    if (!current && !row.current && row.leadEl.firstElementChild?.className === 'number') {
      row.leadEl.firstElementChild.textContent = String(index + 1);
    } else {
      row.leadEl.innerHTML = leadHtml(index, current, playing, loading);
    }
  }
  const wasPlaying = row.current && row.playing;
  const isPlaying = current && playing;
  if (wasPlaying !== isPlaying) {
    row.mainBtn.setAttribute('aria-label', isPlaying ? `Pause ${row.t.title}` : `Play ${row.t.title} by ${row.t.byline}`);
  }
  row.index = index;
  row.current = current;
  row.playing = playing;
  row.loading = loading;
}

function patchRowFav(row, fav) {
  if (row.fav === fav) return;
  row.fav = fav;
  row.starBtn.setAttribute('aria-pressed', String(fav));
  row.starBtn.setAttribute('aria-label', fav ? `Remove ${row.t.title} from favorites` : `Add ${row.t.title} to favorites`);
  row.starBtn.innerHTML = fav ? icon.starFilled : icon.star;
}

function patchRowKept(row, kept) {
  if (row.kept === kept) return;
  row.kept = kept;
  if (kept) {
    const span = document.createElement('span');
    span.className = 'kept';
    span.title = 'On this phone';
    span.innerHTML = icon.onPhone;
    row.li.insertBefore(span, row.starBtn);
    row.keptEl = span;
  } else if (row.keptEl) {
    row.keptEl.remove();
    row.keptEl = null;
  }
}

function patchRowFaces(row) {
  if (row.picVer === picGen) return;
  row.picVer = picGen;
  rowTemplate.innerHTML = faces(row.t);
  const nextFaces = rowTemplate.content.firstElementChild;
  row.facesEl.replaceWith(nextFaces);
  row.facesEl = nextFaces;
}

function sameIds(list) {
  if (!renderedIds || list.length !== renderedIds.length) return false;
  for (let i = 0; i < list.length; i++) if (list[i].id !== renderedIds[i]) return false;
  return true;
}

let lastEmptyHidden = null, lastEmptyText = '';
function renderList(view = visible()) {
  const { all, list } = view;
  renderChips(all);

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
        if (oldRow) patchRowPlayState(oldRow, oldRow.index, false, false, false);
      }
      if (nowId) {
        const curRow = rowPool.get(nowId);
        if (curRow) patchRowPlayState(curRow, curRow.index, true, playing, loading);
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
        if (row) patchRowFaces(row);
      }
      lastListPicGen = picGen;
    }
  } else if (rowPool.size === 0 && list.length > 0) {
    // Cold initial render: parse all rows in one native innerHTML batch, then index into rowPool.
    els.tracks.innerHTML = list.map((t, i) =>
      rowHtml(t, i, nowId === t.id, playing, loading, !!heard.get(t.name)?.favorite, ui.offline.has(t.id))
    ).join('');
    const children = els.tracks.children;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      indexRow(children[i], t, i, nowId === t.id, playing, loading, !!heard.get(t.name)?.favorite, ui.offline.has(t.id));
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
        row = createRow(t, i, isCur, playing, loading, fav, kept);
      } else {
        patchRowPlayState(row, i, isCur, playing, loading);
        patchRowFav(row, fav);
        patchRowKept(row, kept);
        patchRowFaces(row);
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
  const emptyText = ui.search ? `Nothing matches “${ui.search}”.` : 'No songs here.';
  if (emptyText !== lastEmptyText) { els.empty.textContent = emptyText; lastEmptyText = emptyText; }
}

// ---------- Bottom Bar ----------
const lastBar = { shown: null, id: null, title: null, meta: null, problem: null, facesKey: null, playing: null };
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
  const facesKey = `${t.id}:${picGen}`;
  if (facesKey !== lastBar.facesKey) { els.barFaces.innerHTML = faces(t); lastBar.facesKey = facesKey; }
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
  if (ui.sheet === 'player' && playerEls && !ui.seeking) {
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
let sheetKind = null; // 'player' | 'settings' | null
let playerEls = null;
let settingsEls = null;

function renderSheet() {
  const sheet = els.sheet;
  if (!ui.sheet) {
    if (sheetKind !== null || !sheet.hidden) {
      sheet.hidden = true;
      sheet.innerHTML = '';
      sheetKind = null;
      playerEls = null;
      settingsEls = null;
      document.body.classList.remove('sheet-open');
    }
    return;
  }
  if (sheet.hidden) {
    sheet.hidden = false;
    document.body.classList.add('sheet-open');
  }
  if (ui.sheet === 'player') renderPlayerSheet(sheet);
  if (ui.sheet === 'settings') renderSettings(sheet);
}

function mountPlayerSheet(sheet) {
  sheetKind = 'player';
  settingsEls = null;
  sheet.innerHTML = `<div class="sheet-body player-sheet">
    <div class="grabber" aria-hidden="true"></div>
    <div class="sheet-head"><button class="icon" data-action="closeSheet" aria-label="Close player">${icon.down}</button><span class="eyebrow"></span><span class="spacer"></span></div>
    <div class="now"><span class="faces large" aria-hidden="true"></span>
      <div class="now-copy"><h2></h2><p class="now-artist"></p><p class="status" hidden></p><p class="fine"></p></div>
      <button class="icon star big" data-action="favorite"></button>
    </div>
    <p class="problem" hidden></p>
    <div class="seek-row"><span id="timeAt" class="time">0:00</span><input id="seek" type="range" min="0" step="0.1" aria-label="Position"><span id="timeLeft" class="time">–:––</span></div>
    <div class="controls">
      <button class="icon" id="shuffleBtn" data-action="shuffle">${icon.shuffle}</button>
      <button class="icon big" data-action="previous" aria-label="Previous">${icon.previous}</button>
      <button class="icon huge primary" id="sheetToggle" data-action="toggle"></button>
      <button class="icon big" data-action="next" aria-label="Next">${icon.next}</button>
      <button class="icon" id="repeatBtn" data-action="repeat"></button>
    </div>
    <h3>Up next</h3>
    <div class="up-next-wrap"></div>
  </div>`;
  playerEls = {
    eyebrow: sheet.querySelector('.eyebrow'),
    nowFaces: sheet.querySelector('.now .faces'),
    title: sheet.querySelector('.now h2'),
    artist: sheet.querySelector('.now-artist'),
    status: sheet.querySelector('.now .status'),
    fine: sheet.querySelector('.now .fine'),
    favBtn: sheet.querySelector('.now .star'),
    problem: sheet.querySelector('p.problem'),
    timeAt: $('timeAt'),
    seek: $('seek'),
    timeLeft: $('timeLeft'),
    shuffleBtn: $('shuffleBtn'),
    toggleBtn: $('sheetToggle'),
    repeatBtn: $('repeatBtn'),
    upNextWrap: sheet.querySelector('.up-next-wrap'),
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
  lastAtText = ''; lastDurText = ''; lastMax = -1;
}

// The song's singers, each a button that opens all their songs.
function artistHtml(t) {
  if (!t.singers.length) return esc(t.byline);
  return t.singers.map((s) => `<button class="link" data-action="singer" data-singer="${esc(lib.singerName(s))}" aria-label="All songs by ${esc(lib.singerName(s))}">${esc(s)}</button>`).join(' &amp; ');
}

function upNextRow(u, queued) {
  const ready = player.ready(u.id) || ui.offline.has(u.id);
  return `<li data-id="${u.id}"><button class="up-main" data-action="jump" data-id="${u.id}" aria-label="Play ${esc(u.title)} now">${faces(u)}<span class="copy"><span class="title">${esc(u.title)}</span><span class="meta">${queued ? '<span class="queued">Queued</span>' : ''}<span class="artist">${esc(u.byline)}</span></span></span>${ready ? `<span class="kept" title="Ready">${icon.onPhone}</span>` : ''}</button>
    <button class="icon" data-action="dequeue" data-id="${u.id}" aria-label="Remove ${esc(u.title)} from Up next">${icon.close}</button>
    <button class="icon grip" aria-label="Move ${esc(u.title)}: drag, or use the up and down arrow keys">${icon.grip}</button></li>`;
}

const UP_NEXT_SHOWN = 100;
function renderPlayerSheet(sheet) {
  const t = player.current();
  if (!t) { ui.sheet = null; renderSheet(); return; }
  if (sheetKind !== 'player' || !playerEls) mountPlayerSheet(sheet);

  const p = playerEls, last = p.last;
  const s = player.state;
  const heard = sync.heard().get(t.name);
  const fav = !!heard?.favorite;

  const eyebrow = t.folder || ui.folder?.name || 'Now playing';
  if (last.eyebrow !== eyebrow) { p.eyebrow.textContent = eyebrow; last.eyebrow = eyebrow; }

  const facesKey = `${t.id}:${picGen}`;
  if (last.facesKey !== facesKey) { p.nowFaces.innerHTML = faceItems(t); last.facesKey = facesKey; }

  if (last.trackId !== t.id || last.title !== t.title) { p.title.textContent = t.title; last.title = t.title; }
  if (last.trackId !== t.id || last.artist !== t.byline) { p.artist.innerHTML = artistHtml(t); last.artist = t.byline; }

  const statusKey = t.status ? `${t.status.tone}\0${t.status.label}\0${t.status.detail || ''}` : '';
  if (last.statusKey !== statusKey) {
    last.statusKey = statusKey;
    p.status.hidden = !t.status;
    if (t.status) {
      p.status.innerHTML = `<span class="dot" data-tone="${esc(t.status.tone)}"></span>${esc(t.status.label)}${t.status.detail ? ` · ${esc(t.status.detail)}` : ''}`;
    }
  }

  const fine = `${heard?.plays ? `${heard.plays} ${heard.plays === 1 ? 'play' : 'plays'}` : 'Not played yet'}${ui.offline.has(t.id) ? ' · On this phone' : ''}`;
  if (last.fine !== fine) { p.fine.textContent = fine; last.fine = fine; }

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
    p.shuffleBtn.setAttribute('aria-label', s.shuffle ? 'Shuffle on' : 'Shuffle off');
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
  const upNext = player.upNext(UP_NEXT_SHOWN);
  const queued = player.queuedCount();
  const more = player.upNextCount() - upNext.length;
  const upNextKey = `${s.repeat}|${picGen}|${queued}|${more}|${upNext.map((u) => `${u.id}:${player.ready(u.id) || ui.offline.has(u.id) ? 1 : 0}`).join(',')}`;
  if (last.upNextKey !== upNextKey) {
    last.upNextKey = upNextKey;
    p.upNextWrap.innerHTML = upNext.length
      ? `<ol class="up-next">${upNext.map((u, i) => upNextRow(u, i < queued)).join('')}</ol>${more > 0 ? `<p class="fine">And ${count(more, 'more song')}.</p>` : ''}`
      : `<p class="fine">${s.repeat === 'all' ? 'The list starts again after this song.' : 'This is the last song.'}</p>`;
  }
}

function mountSettings(sheet) {
  sheetKind = 'settings';
  playerEls = null;
  sheet.innerHTML = `<div class="sheet-body settings">
    <div class="sheet-head"><h2>Settings</h2><span class="spacer"></span><button class="icon" data-action="closeSheet" aria-label="Close settings">${icon.close}</button></div>
    <section><h3>Google account</h3>
      <p class="set-account"></p>
      <div class="row set-account-row"></div>
    </section>
    <section><h3>Music folder</h3>
      <p class="set-folder"></p>
      <form data-form="folder" class="row"><input name="folder" placeholder="Folder name or link" autocomplete="off"><button>Change</button></form>
    </section>
    <section><h3>Songs on this phone</h3>
      <label class="toggle"><input type="checkbox" data-action="keep"> Keep songs on this phone after playing them</label>
      <p class="set-offline"></p>
      <p class="fine" id="usage"></p>
      <div class="row set-offline-row"></div>
    </section>
    <section><h3>Favorites and plays</h3>
      <p class="set-sync"></p>
    </section>
    <section><h3>Diagnostics</h3>
      <p class="fine">While you’re signed in, this log saves itself to “${esc(appFolderName)}” as log-${esc(sync.device)}.txt.</p>
      <div class="row"><button data-action="saveLog">Save log now</button><button data-action="copyLog">Copy log</button></div>
      <pre class="log"></pre>
    </section>
    <p class="fine">Listen version ${VERSION}${demo ? ' · demo' : ''} · <a href="https://github.com/KolibreKrit/listen" target="_blank" rel="noopener">source</a></p>
  </div>`;
  settingsEls = {
    account: sheet.querySelector('.set-account'),
    accountRow: sheet.querySelector('.set-account-row'),
    folder: sheet.querySelector('.set-folder'),
    keepCheck: sheet.querySelector('input[data-action="keep"]'),
    offline: sheet.querySelector('.set-offline'),
    usage: $('usage'),
    offlineRow: sheet.querySelector('.set-offline-row'),
    syncInfo: sheet.querySelector('.set-sync'),
    logPre: sheet.querySelector('.log'),
    last: {},
  };
}

function renderUsage() {
  offline.usage().then((usage) => {
    if (usage && sheetKind === 'settings' && settingsEls?.usage) {
      settingsEls.usage.textContent = `This site uses ${lib.megabytes(usage.used)} of the space your browser allows it.`;
    }
  });
}

function renderSettings(sheet) {
  if (sheetKind !== 'settings' || !settingsEls) mountSettings(sheet);
  const s = settingsEls, last = s.last;
  const email = store.get('email', null);
  const authed = drive.authed();

  const accountText = authed
    ? `Signed in${email ? ` as ${email}` : ''}. Sign-in lasts until ${time(drive.expiresAt())}; after that, the next song that isn’t on this phone asks you to sign in again.`
    : `Not signed in${email ? ` (last: ${email})` : ''}.`;
  if (last.accountText !== accountText) { s.account.textContent = accountText; last.accountText = accountText; }
  if (last.authed !== authed) {
    s.accountRow.innerHTML = authed ? '<button data-action="signOut">Sign out</button>' : '<button class="primary" data-action="signIn">Sign in with Google</button>';
    last.authed = authed;
  }

  const folderHtml = `${ui.folder ? `Playing <strong>${esc(ui.folder.name)}</strong>.` : 'No folder chosen yet.'}${ui.otherFiles.length && ui.otherFolder && otherSongs ? ` Other songs are everything else in <strong>${esc(ui.otherFolder.name)}</strong> and the folders inside it.` : ''} Any Google Drive folder of MP3s works.`;
  if (last.folderHtml !== folderHtml) { s.folder.innerHTML = folderHtml; last.folderHtml = folderHtml; }

  s.keepCheck.checked = ui.keep;

  const offKey = `${tracksGen}:${offlineGen}`;
  if (last.offKey !== offKey) {
    last.offKey = offKey;
    renderUsage();
    let keptCount = 0, keptBytes = 0, allBytes = 0;
    const missing = { main: 0, other: 0 };
    for (const t of allTracks) {
      allBytes += t.bytes;
      if (ui.offline.has(t.id)) { keptCount++; keptBytes += t.bytes; }
      else missing[t.other ? 'other' : 'main'] += t.bytes || 1;
    }
    last.keptCount = keptCount;
    last.missing = missing;
    s.offline.textContent = `${keptCount} of ${allTracks.length} songs on this phone (${lib.megabytes(keptBytes)} of ${lib.megabytes(allBytes)}). Songs on this phone play with no connection and no sign-in.`;
  }

  const d = ui.downloading;
  const dlHtml = d
    ? `<span>Downloading ${d.done} of ${d.total}…</span><button data-action="stopDownload">Stop</button>`
    : `${(allTracks.some((t) => t.other) ? ['main', 'other'] : ['main']).map((k) =>
      `<button data-action="downloadAll" data-key="${k}" ${last.missing[k] ? '' : 'disabled'}>Download ${esc(playlistName(k))}${last.missing[k] > 1 ? ` (${lib.megabytes(last.missing[k])})` : ''}</button>`).join('')}<button data-action="forgetAll" ${last.keptCount ? '' : 'disabled'}>Remove all from this phone</button>`;
  if (last.dlHtml !== dlHtml) { s.offlineRow.innerHTML = dlHtml; last.dlHtml = dlHtml; }

  const extras = sync.extras();
  const syncText = `Saved to your Google Drive in the private folder “${appFolderName}”, one file per device${sync.pending() ? '. Some changes are waiting to be saved' : ''}.${extras ? ` Includes extras from ${extras.source || 'a companion app'}, updated ${dateTimeFmt.format(new Date(extras.generated_at))}.` : ''}`;
  if (last.syncText !== syncText) { s.syncInfo.textContent = syncText; last.syncText = syncText; }

  const logText = diag.recent(30).join('\n');
  if (last.logText !== logText) { s.logPre.textContent = logText; last.logText = logText; }
}

// ---------- Song menu, messages and singers ----------
let toastTimer = null;
function toast(text) {
  els.toast.textContent = text;
  els.toast.classList.add('shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('shown'), 2600);
}

function openMenu(t) {
  const item = (action, svg, label, extra = '') => `<button data-action="${action}" data-id="${t.id}" ${extra}>${svg}<span>${esc(label)}</span></button>`;
  const songsBy = (name) => allTracks.filter((x) => x.people.some((p) => lib.sameSinger(p, name))).length;
  const people = t.people.filter((name) => !ui.singer || !lib.sameSinger(name, ui.singer));
  els.menu.innerHTML = `<div class="menu-head">${faces(t)}<span class="copy"><span id="menuTitle" class="title">${esc(t.title)}</span><span class="meta"><span class="artist">${esc(t.byline)}</span></span></span></div>
    ${item('playNext', icon.playNext, 'Play next')}
    ${item('addToQueue', icon.queueAdd, 'Add to queue')}
    ${people.map((name) => item('singer', icon.singer, `All songs by ${name} (${songsBy(name)})`, `data-singer="${esc(name)}"`)).join('')}
    <button class="menu-cancel" data-action="closeMenu">Cancel</button>`;
  els.menu.showModal();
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

// A singer's songs are a step in the browser's history, so the phone's back gesture leaves them.
let beforeSinger = null; // the search, filter and place in the list to go back to
function showSinger(name) {
  const leaving = ui.singer && !name;
  ui.singer = name;
  const back = leaving ? beforeSinger : null;
  ui.search = els.search.value = back?.search || '';
  ui.filter = back?.filter || 'all';
  showPlaylist();
  render();
  const top = back?.top || 0;
  scrollTo(0, top);
  requestAnimationFrame(() => scrollTo(0, top)); // after the browser restores its own idea of the place
}
window.addEventListener('popstate', () => {
  els.menu.close();
  const name = history.state?.singer || null;
  if (name !== ui.singer) showSinger(name);
});

// ---------- Actions ----------
const byId = (id) => trackById.get(id);
const actions = {
  more(el) { const t = byId(el.dataset.id); if (t) openMenu(t); },
  closeMenu() { els.menu.close(); },
  playNext(el) { enqueue(el.dataset.id, true); },
  addToQueue(el) { enqueue(el.dataset.id, false); },
  dequeue(el) {
    const t = byId(el.dataset.id);
    player.dequeue(el.dataset.id);
    if (t) toast(`“${t.title}” removed from Up next`);
  },
  singer(el) {
    const name = el.dataset.singer;
    els.menu.close();
    if (ui.sheet) { ui.sheet = null; renderSheet(); }
    if (ui.singer && lib.sameSinger(ui.singer, name)) return;
    if (ui.singer) history.replaceState({ singer: name }, '');
    else { beforeSinger = { search: ui.search, filter: ui.filter, top: scrollY }; history.pushState({ singer: name }, ''); }
    showSinger(name);
  },
  closeSinger() { history.back(); },
  playlist(el) {
    ui.playlist = el.dataset.key;
    store.set('playlist', ui.playlist);
    ui.filter = 'all'; // the other playlist may not have the chosen filter
    showPlaylist();
    render();
  },
  play(el) {
    const t = byId(el.dataset.id);
    if (!t) return;
    if (player.current()?.id === t.id && !player.state.problem) { actions.toggle(); return; }
    const ids = visible().list.map((x) => x.id);
    withDrive(t, () => player.playList(ids, t.id));
  },
  favorite(el) {
    const t = byId(el.dataset.id);
    if (t) sync.favorite(t, !sync.heard().get(t.name)?.favorite);
  },
  filter(el) { ui.filter = ui.filter === el.dataset.key && el.dataset.key !== 'all' ? 'all' : el.dataset.key; const v = visible(); renderHead(v); renderList(v); },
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
  openPlayer() { ui.sheet = 'player'; renderSheet(); renderTime(); },
  openSettings() { ui.sheet = 'settings'; renderSheet(); },
  closeSheet() { ui.sheet = null; renderSheet(); },
  signIn() { ui.error = null; withDrive(null, () => render()); },
  signOut() { drive.signOut(); log('Signed out'); render(); },
  dismiss() { ui.error = null; renderBanners(); },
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
    log('Removed songs from this phone');
    render();
  },
  downloadAll(el) { const key = el.dataset.key; withDrive(null, () => downloadAll(key)); },
  stopDownload() { ui.downloading?.stop(); },
  saveLog() { withDrive(null, () => diag.save().then(() => { ui.error = null; log('Saved the log to Drive'); })); },
  copyLog() { navigator.clipboard?.writeText(diag.text()).then(() => log('Copied the log')); },
};

async function downloadAll(key) {
  const missing = inPlaylist(key).filter((t) => !ui.offline.has(t.id));
  let stopped = false;
  let controller = null;
  ui.downloading = { done: 0, total: missing.length, stop: () => { stopped = true; controller?.abort(); } };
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
      ui.error = error instanceof SignInNeeded ? 'Sign-in ran out during the download. Sign in and choose Download again.' : `Stopped downloading at “${t.title}”: ${error.message}`;
      break;
    } finally {
      controller = null;
    }
    ui.downloading.done += 1;
    render();
  }
  log(`Downloaded ${ui.downloading.done} of ${missing.length} songs to this phone`);
  ui.downloading = null;
  render();
}

swipePlayer(els.sheet, {
  active: () => ui.sheet === 'player',
  next: () => withDrive(player.peek(1), () => player.next('swipe')),
  previous: () => withDrive(player.peek(-1), () => player.previous('swipe', { skip: true })),
  close: () => { if (ui.sheet === 'player') actions.closeSheet(); },
});
reorder(els.sheet, {
  start: () => { ui.sorting = true; },
  end: () => { ui.sorting = false; renderSheet(); },
  move: (id, anchor) => player.moveAfter(id, anchor),
});
els.menu.addEventListener('click', (event) => { if (event.target === els.menu) els.menu.close(); }); // a tap outside it

document.addEventListener('click', (event) => {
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
  withDrive(null, async () => {
    try {
      ui.folder = await drive.findFolder(text);
      store.set('folder', ui.folder);
      log(`Chose the folder “${ui.folder.name}”`);
      ui.sheet = null;
      ui.refreshedAt = 0;
      await refresh();
    } catch (error) {
      ui.error = error.message;
      render();
    }
  });
});
els.search.addEventListener('input', (e) => { ui.search = e.target.value; const v = visible(); renderHead(v); renderList(v); });
els.search.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; ui.search = ''; const v = visible(); renderHead(v); renderList(v); } });
els.sort.innerHTML = lib.SORTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
els.sort.value = ui.sort;
els.sort.addEventListener('change', (e) => { ui.sort = e.target.value; store.set('sort', ui.sort); const v = visible(); renderHead(v); renderList(v); });
els.playAll.innerHTML = `${icon.play}<span>Play</span>`;
els.shuffleAll.innerHTML = `${icon.shuffle}<span>Shuffle</span>`;
els.settingsBtn.innerHTML = icon.settings;
$('singerBack').innerHTML = icon.back;
els.refresh.innerHTML = icon.refresh;
els.barNext.innerHTML = icon.next;
document.querySelector('.search-icon').innerHTML = icon.search;
document.addEventListener('keydown', (e) => {
  if (els.menu.open) return; // it closes itself
  if (e.key === 'Escape' && ui.sheet) { ui.sheet = null; renderSheet(); }
  if (e.key === ' ' && e.target === document.body) { e.preventDefault(); actions.toggle(); }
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
window.addEventListener('online', () => { renderBanners(); if (ui.sheet === 'settings') renderSheet(); });
window.addEventListener('offline', () => { renderBanners(); if (ui.sheet === 'settings') renderSheet(); });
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
