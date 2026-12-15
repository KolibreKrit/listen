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

const ui = {
  search: '',
  filter: 'all',
  sort: store.get('sort', 'saved'),
  sheet: null,                       // 'player' | 'settings' | null
  folder: store.get('folder', null), // { id, name }
  files: store.get('files', []),
  refreshing: false,
  refreshedAt: 0,
  error: null,
  offline: new Set(),
  keep: store.get('keep', true),
  downloading: null,                 // { done, total, stop }
  update: false,
  seeking: false,
};
let tracks = [];
let wasAuthed = false;

const drive = demo ? (await import('./demo.js')).createDemoDrive() : createDrive({ clientId: config.clientId, appFolderName, onAuth });
const sync = createSync({ drive, log, onChange: () => { render(); } });
diag.attach(drive, sync.device);

function onAuth(kind) {
  if (kind === 'signed-in') {
    log(`Signed in to Google; good until ${time(drive.expiresAt())}`);
    ui.error = null;
    if (!ui.refreshedAt || !tracks.length) refresh(); else { sync.push(); diag.save(); }
  }
  if (kind === 'expired') log('Google sign-in ran out (Drive said 401)');
  render();
}

// ---------- Pictures ----------
const pictureUrls = new Map(); // singer → object URL | 'loading' | 'none'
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
    render();
    player.refreshSession();
  })().catch(() => pictureUrls.set(singer, 'none'));
  return null;
}
const hue = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
function faces(track, size = '') {
  const singers = track.singers.length ? track.singers.slice(0, 3) : [track.title];
  return `<span class="faces ${size}" aria-hidden="true">${singers.map((s) => {
    const url = picture(s);
    return url ? `<img class="face" src="${esc(url)}" alt="">`
      : `<span class="face initials" style="--h:${hue(s)}">${esc(s.replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '♪')}</span>`;
  }).join('')}</span>`;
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
    offline.keepSong(track, blob).then(() => { ui.offline.add(track.id); render(); })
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
function build() {
  const extras = sync.extras()?.tracks || {};
  tracks = ui.files.map((f) => lib.makeTrack(f, extras[f.name]));
  player.setTracks(tracks);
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
    const [files] = await Promise.all([drive.listAudio(ui.folder.id), sync.pull().catch((error) => log(`Couldn't read the ${appFolderName} folder: ${error.message}`))]);
    ui.files = files.map(({ id, name, size, modifiedTime, mimeType }) => ({ id, name, size, modifiedTime, mimeType }));
    store.set('files', ui.files);
    ui.refreshedAt = Date.now();
    build();
    ui.offline = await offline.songs(tracks);
    log(`Loaded ${tracks.length} songs from “${ui.folder.name}”`);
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

function visible() {
  const heard = sync.heard();
  const all = lib.filters(tracks, heard, ui.offline);
  const chosen = all.find((f) => f.key === ui.filter) || all[0];
  return { all, list: lib.sort(lib.search(tracks.filter(chosen.test), ui.search), ui.sort, heard) };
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
  renderHead();
  renderBanners();
  renderList();
  renderBar();
  renderSheet();
  renderTime();
}

function renderHead() {
  const heard = sync.heard();
  const favorites = tracks.filter((t) => heard.get(t.name)?.favorite).length;
  const plays = tracks.reduce((n, t) => n + (heard.get(t.name)?.plays || 0), 0);
  $('subtitle').textContent = tracks.length
    ? `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'} in ${ui.folder?.name || 'your folder'}` +
      (favorites ? ` · ${favorites} ${favorites === 1 ? 'favorite' : 'favorites'}` : '') + (plays ? ` · ${plays} ${plays === 1 ? 'play' : 'plays'}` : '')
    : ui.refreshing ? 'Reading your folder…' : 'Your music in Google Drive';
  const empty = !visible().list.length;
  $('playAll').disabled = empty;
  $('shuffleAll').disabled = empty;
  $('refresh').classList.toggle('spinning', ui.refreshing);
}

function banner(tone, text, action = '', label = '') {
  return `<div class="banner" data-tone="${tone}"><span>${text}</span>${action ? `<button class="small" data-action="${action}">${label}</button>` : ''}</div>`;
}
function renderBanners() {
  const out = [];
  if (ui.update) out.push(banner('info', 'A newer version of Listen is ready.', 'reload', 'Reload'));
  if (!drive.configured) out.push(banner('warn', 'This copy has no Google client ID yet. The README says how to add one.'));
  else if (!drive.authed()) {
    out.push(tracks.length
      ? banner('info', ui.offline.size ? `Signed out of Google. The ${ui.offline.size} songs on this phone still play.` : 'Signed out of Google.', 'signIn', 'Sign in')
      : banner('info', 'Sign in with Google to load your music from Drive.', 'signIn', 'Sign in with Google'));
  }
  if (navigator.onLine === false) out.push(banner('warn', 'No connection. Songs on this phone still play.'));
  if (ui.error) out.push(banner('warn', esc(ui.error), 'dismiss', 'OK'));
  if (drive.authed() && !ui.folder && !config.folder && !demo && !ui.refreshing)
    out.push(`<div class="banner" data-tone="info"><form data-form="folder" class="folder-form"><span>Which Drive folder holds your music?</span><input name="folder" placeholder="Folder name or link" autocomplete="off"><button class="small">Use folder</button></form></div>`);
  redraw($('banners'), out.join(''));
}

let listKey = '';
function renderList() {
  const { all, list } = visible();
  const heard = sync.heard();
  const now = player.current();
  const key = JSON.stringify([list.map((t) => t.id), all.map((f) => f.count), ui.filter, now?.id, player.state.playing, player.state.loading,
    [...ui.offline].sort(), list.map((t) => heard.get(t.name)?.favorite), [...pictureUrls.values()].filter((u) => u.startsWith('blob:')).length]);
  if (key === listKey) return;
  listKey = key;
  $('chips').innerHTML = all.filter((f) => f.key === 'all' || f.key === ui.filter || f.count)
    .map((f) => `<button class="chip" data-action="filter" data-key="${esc(f.key)}" aria-pressed="${f.key === ui.filter}">${f.tone ? `<span class="dot" data-tone="${esc(f.tone)}"></span>` : ''}${f.key === 'favorites' ? icon.starFilled : ''}${esc(f.label)}<span class="count">${f.count}</span></button>`).join('');
  $('tracks').innerHTML = list.map((t, i) => {
    const current = now?.id === t.id;
    const fav = !!heard.get(t.name)?.favorite;
    const lead = current && player.state.loading ? '<span class="spinner"></span>'
      : current && player.state.playing ? '<span class="equalizer"><i></i><i></i><i></i></span>' : `<span class="number">${i + 1}</span>`;
    return `<li class="track"${current ? ' data-current' : ''}>
      <button class="track-main" data-action="play" data-id="${t.id}" aria-label="${esc(current && player.state.playing ? `Pause ${t.title}` : `Play ${t.title} by ${t.artist}`)}">
        <span class="lead">${lead}</span>${faces(t)}
        <span class="copy"><span class="title">${esc(t.title)}</span><span class="meta"><span class="artist">${esc(t.artist || 'Unknown artist')}</span>${t.status ? `<span class="status" title="${esc(t.status.detail || '')}"><span class="dot" data-tone="${esc(t.status.tone)}"></span>${esc(t.status.label)}</span>` : ''}</span></span>
      </button>
      ${ui.offline.has(t.id) ? `<span class="kept" title="On this phone">${icon.onPhone}</span>` : ''}
      <button class="icon star" data-action="favorite" data-id="${t.id}" aria-pressed="${fav}" aria-label="${fav ? `Remove ${esc(t.title)} from favorites` : `Add ${esc(t.title)} to favorites`}">${fav ? icon.starFilled : icon.star}</button>
    </li>`;
  }).join('');
  $('empty').hidden = !!list.length || !tracks.length;
  $('empty').textContent = ui.search ? `Nothing matches “${ui.search}”.` : 'No songs here.';
}

function renderBar() {
  const t = player.current();
  $('bar').hidden = !t;
  document.body.classList.toggle('with-bar', !!t);
  if (!t) return;
  const p = player.state.problem;
  $('barTitle').textContent = t.title;
  $('barMeta').textContent = p ? p.message : player.state.loading ? 'Loading…' : t.artist;
  $('barMeta').classList.toggle('problem', !!p);
  $('barFaces').innerHTML = faces(t);
  $('barToggle').innerHTML = player.state.playing ? icon.pause : icon.play;
  $('barToggle').setAttribute('aria-label', player.state.playing ? 'Pause' : 'Play');
}

function renderTime() {
  const a = player.audio, d = a.duration, at = a.currentTime || player.state.resumeAt || 0;
  const share = d > 0 && Number.isFinite(d) ? Math.min(1, at / d) : 0;
  $('barProgress').style.width = `${share * 100}%`;
  if (ui.sheet === 'player' && !ui.seeking) {
    const seek = $('seek');
    if (seek) { seek.max = Number.isFinite(d) ? d : 0; seek.value = at; seek.style.setProperty('--at', `${share * 100}%`); }
    if ($('timeAt')) $('timeAt').textContent = lib.clock(at);
    if ($('timeLeft')) $('timeLeft').textContent = Number.isFinite(d) ? lib.clock(d) : '–:––';
  }
}

function renderSheet() {
  const sheet = $('sheet');
  sheet.hidden = !ui.sheet;
  document.body.classList.toggle('sheet-open', !!ui.sheet);
  if (ui.sheet === 'player') renderPlayerSheet(sheet);
  if (ui.sheet === 'settings') renderSettings(sheet);
}

function renderPlayerSheet(sheet) {
  const t = player.current();
  if (!t) { ui.sheet = null; sheet.hidden = true; return; }
  const s = player.state, fav = !!sync.heard().get(t.name)?.favorite, heard = sync.heard().get(t.name);
  const upNext = player.upNext(25);
  const focusId = document.activeElement?.id;
  sheet.innerHTML = `<div class="sheet-body player-sheet">
    <div class="sheet-head"><button class="icon" data-action="closeSheet" aria-label="Close player">${icon.down}</button><span class="eyebrow">${esc(ui.folder?.name || 'Now playing')}</span><span class="spacer"></span></div>
    <div class="now">${faces(t, 'large')}
      <div class="now-copy"><h2>${esc(t.title)}</h2><p>${esc(t.artist)}</p>
      ${t.status ? `<p class="status"><span class="dot" data-tone="${esc(t.status.tone)}"></span>${esc(t.status.label)}${t.status.detail ? ` · ${esc(t.status.detail)}` : ''}</p>` : ''}
      <p class="fine">${heard?.plays ? `${heard.plays} ${heard.plays === 1 ? 'play' : 'plays'}` : 'Not played yet'}${ui.offline.has(t.id) ? ' · On this phone' : ''}</p></div>
      <button class="icon star big" data-action="favorite" data-id="${t.id}" aria-pressed="${fav}" aria-label="${fav ? 'Remove from favorites' : 'Add to favorites'}">${fav ? icon.starFilled : icon.star}</button>
    </div>
    ${s.problem ? `<p class="problem">${esc(s.problem.message)}${s.problem.signIn ? ' <button class="small" data-action="signIn">Sign in</button>' : ''}</p>` : ''}
    <div class="seek-row"><span id="timeAt" class="time">0:00</span><input id="seek" type="range" min="0" step="0.1" aria-label="Position"><span id="timeLeft" class="time">–:––</span></div>
    <div class="controls">
      <button class="icon" id="shuffleBtn" data-action="shuffle" aria-pressed="${s.shuffle}" aria-label="${s.shuffle ? 'Shuffle on' : 'Shuffle off'}">${icon.shuffle}</button>
      <button class="icon big" data-action="previous" aria-label="Previous">${icon.previous}</button>
      <button class="icon huge primary" id="sheetToggle" data-action="toggle" aria-label="${s.playing ? 'Pause' : 'Play'}">${s.loading ? '<span class="spinner"></span>' : s.playing ? icon.pause : icon.play}</button>
      <button class="icon big" data-action="next" aria-label="Next">${icon.next}</button>
      <button class="icon" id="repeatBtn" data-action="repeat" aria-pressed="${s.repeat !== 'off'}" aria-label="${{ off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[s.repeat]}">${s.repeat === 'one' ? icon.repeatOne : icon.repeat}</button>
    </div>
    <h3>Up next</h3>
    ${upNext.length ? `<ol class="up-next">${upNext.map((u) => `<li><button data-action="jump" data-id="${u.id}">${faces(u)}<span class="copy"><span class="title">${esc(u.title)}</span><span class="meta">${esc(u.artist)}</span></span>${player.ready(u.id) || ui.offline.has(u.id) ? `<span class="kept" title="Ready">${icon.onPhone}</span>` : ''}</button></li>`).join('')}</ol>`
      : `<p class="fine">${s.repeat === 'all' ? 'The list starts again after this song.' : 'This is the last song.'}</p>`}
  </div>`;
  if (focusId && $(focusId)) $(focusId).focus();
  const seek = $('seek');
  seek.addEventListener('input', () => { ui.seeking = true; $('timeAt').textContent = lib.clock(+seek.value); seek.style.setProperty('--at', `${(seek.value / (seek.max || 1)) * 100}%`); });
  seek.addEventListener('change', () => { player.seek(+seek.value); ui.seeking = false; });
}

async function renderSettings(sheet) {
  const email = store.get('email', null);
  const kept = tracks.filter((t) => ui.offline.has(t.id));
  const keptBytes = kept.reduce((n, t) => n + t.bytes, 0), allBytes = tracks.reduce((n, t) => n + t.bytes, 0);
  const d = ui.downloading;
  const scroll = sheet.querySelector('.sheet-body')?.scrollTop || 0;
  redraw(sheet, `<div class="sheet-body settings">
    <div class="sheet-head"><h2>Settings</h2><span class="spacer"></span><button class="icon" data-action="closeSheet" aria-label="Close settings">${icon.close}</button></div>
    <section><h3>Google account</h3>
      <p>${drive.authed() ? `Signed in${email ? ` as ${esc(email)}` : ''}. Sign-in lasts until ${time(drive.expiresAt())}; after that, the next song that isn’t on this phone asks you to sign in again.` : `Not signed in${email ? ` (last: ${esc(email)})` : ''}.`}</p>
      <div class="row">${drive.authed() ? '<button data-action="signOut">Sign out</button>' : '<button class="primary" data-action="signIn">Sign in with Google</button>'}</div>
    </section>
    <section><h3>Music folder</h3>
      <p>${ui.folder ? `Playing <strong>${esc(ui.folder.name)}</strong>.` : 'No folder chosen yet.'} Any Google Drive folder of MP3s works.</p>
      <form data-form="folder" class="row"><input name="folder" placeholder="Folder name or link" autocomplete="off"><button>Change</button></form>
    </section>
    <section><h3>Songs on this phone</h3>
      <label class="toggle"><input type="checkbox" data-action="keep" ${ui.keep ? 'checked' : ''}> Keep songs on this phone after playing them</label>
      <p>${kept.length} of ${tracks.length} songs on this phone (${lib.megabytes(keptBytes)} of ${lib.megabytes(allBytes)}). Songs on this phone play with no connection and no sign-in.</p>
      <p class="fine" id="usage"></p>
      <div class="row">${d ? `<span>Downloading ${d.done} of ${d.total}…</span><button data-action="stopDownload">Stop</button>`
        : `<button data-action="downloadAll" ${kept.length === tracks.length ? 'disabled' : ''}>Download all</button><button data-action="forgetAll" ${kept.length ? '' : 'disabled'}>Remove all from this phone</button>`}</div>
    </section>
    <section><h3>Favorites and plays</h3>
      <p>Saved to your Google Drive in the private folder “${esc(appFolderName)}”, one file per device${sync.pending() ? '. Some changes are waiting to be saved' : ''}.${sync.extras() ? ` Includes extras from ${esc(sync.extras().source || 'a companion app')}, updated ${new Date(sync.extras().generated_at).toLocaleString()}.` : ''}</p>
    </section>
    <section><h3>Diagnostics</h3>
      <p class="fine">While you’re signed in, this log saves itself to “${esc(appFolderName)}” as log-${esc(sync.device)}.txt.</p>
      <div class="row"><button data-action="saveLog">Save log now</button><button data-action="copyLog">Copy log</button></div>
      <pre class="log">${esc(diag.recent(30).join('\n'))}</pre>
    </section>
    <p class="fine">Listen version ${VERSION}${demo ? ' · demo' : ''} · <a href="https://github.com/KolibreKrit/listen" target="_blank" rel="noopener">source</a></p>
  </div>`);
  sheet.querySelector('.sheet-body').scrollTop = scroll;
  const usage = await offline.usage();
  if (usage && $('usage')) $('usage').textContent = `This site uses ${lib.megabytes(usage.used)} of the space your browser allows it.`;
}

// ---------- Actions ----------
const byId = (id) => tracks.find((t) => t.id === id);
const actions = {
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
  filter(el) { ui.filter = ui.filter === el.dataset.key && el.dataset.key !== 'all' ? 'all' : el.dataset.key; render(); },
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
  openPlayer() { ui.sheet = 'player'; render(); },
  openSettings() { ui.sheet = 'settings'; render(); },
  closeSheet() { ui.sheet = null; render(); },
  signIn() { ui.error = null; withDrive(null, () => render()); },
  signOut() { drive.signOut(); log('Signed out'); render(); },
  dismiss() { ui.error = null; render(); },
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
    ui.offline = await offline.songs(tracks);
    log('Removed songs from this phone');
    render();
  },
  downloadAll() { withDrive(null, () => downloadAll()); },
  stopDownload() { ui.downloading?.stop(); },
  saveLog() { withDrive(null, () => diag.save().then(() => { ui.error = null; log('Saved the log to Drive'); })); },
  copyLog() { navigator.clipboard?.writeText(diag.text()).then(() => log('Copied the log')); },
};

async function downloadAll() {
  const missing = tracks.filter((t) => !ui.offline.has(t.id));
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
    } catch (error) {
      if (error.name === 'AbortError') break;
      ui.error = error instanceof SignInNeeded ? 'Sign-in ran out during the download. Sign in and choose Download all again.' : `Stopped downloading at “${t.title}”: ${error.message}`;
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
$('search').addEventListener('input', (e) => { ui.search = e.target.value; render(); });
$('search').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; ui.search = ''; render(); } });
$('sort').innerHTML = lib.SORTS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
$('sort').value = ui.sort;
$('sort').addEventListener('change', (e) => { ui.sort = e.target.value; store.set('sort', ui.sort); render(); });
$('playAll').innerHTML = `${icon.play}<span>Play</span>`;
$('shuffleAll').innerHTML = `${icon.shuffle}<span>Shuffle</span>`;
$('settingsBtn').innerHTML = icon.settings;
$('refresh').innerHTML = icon.refresh;
$('barNext').innerHTML = icon.next;
document.querySelector('.search-icon').innerHTML = icon.search;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.sheet) { ui.sheet = null; render(); }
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
      render();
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
window.addEventListener('online', render);
window.addEventListener('offline', render);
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
build();
offline.songs(tracks).then((ids) => {
  ui.offline = ids;
  render();
  const cur = player.current();
  if (cur && ids.has(cur.id)) player.warm(cur);
});
render();
if (drive.authed()) refresh();
checkVersion();
