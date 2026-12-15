// The queue and the audio element. Knows nothing about the page; the app gives it a way to get
// a song's audio (`source`) and hears about changes through `onChange` and `onPlayed`.
import { store } from './store.js';
import { playThreshold, shuffled } from './library.js';
import { SignInNeeded } from './drive.js';

export function createPlayer({ source, onChange, onPlayed, log, artwork }) {
  const audio = new Audio();
  audio.preload = 'auto';
  const saved = store.get('player', {});
  const state = {
    tracks: new Map(),               // id → track
    order: saved.order || [],        // ids in play order
    original: saved.original || [],  // ids before shuffling
    index: saved.index || 0,
    shuffle: !!saved.shuffle,
    repeat: ['off', 'all', 'one'].includes(saved.repeat) ? saved.repeat : 'off',
    playing: false,
    loading: false,
    problem: null,                   // { message, signIn? }
    resumeAt: saved.time || 0,
  };
  const urls = new Map();            // id → object URL for nearby songs
  const inflight = new Map();        // id → { promise, controller } for active downloads
  let listened = 0, lastTime = 0, counted = false, attempt = 0, prefetchGen = 0;
  let awaiting = false;              // the chosen song is still on its way, and `audio` holds the one before it

  const current = () => state.tracks.get(state.order[state.index]) || null;
  const remember = () => store.set('player', { order: state.order, original: state.original, index: state.index,
    shuffle: state.shuffle, repeat: state.repeat, time: audio.currentTime || state.resumeAt || 0 });
  const changed = (persist = true) => { if (persist) remember(); onChange(); };

  function nearbyIds(offsets = [-1, 0, 1, 2]) {
    const n = state.order.length;
    const ids = new Set();
    if (!n) return ids;
    for (const d of offsets) {
      const id = state.order[((state.index + d) % n + n) % n];
      if (id) ids.add(id);
    }
    return ids;
  }

  function pruneUrls() {
    const keep = nearbyIds([-1, 0, 1, 2]);
    for (const [id, u] of urls) {
      if (!keep.has(id) && u !== audio.src) { URL.revokeObjectURL(u); urls.delete(id); }
    }
  }

  function abortExcept(keep) {
    for (const [id, entry] of [...inflight]) {
      if (!keep.has(id)) {
        inflight.delete(id);
        entry.controller.abort();
      }
    }
  }

  // Object URLs for the current song and the next two; deduplicates in-flight downloads and releases older URLs.
  function url(track) {
    if (urls.has(track.id)) return Promise.resolve(urls.get(track.id));
    if (inflight.has(track.id)) return inflight.get(track.id).promise;
    const controller = new AbortController();
    const entry = { controller, promise: null };
    entry.promise = (async () => {
      const blob = await source(track, controller.signal);
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const made = URL.createObjectURL(blob);
      urls.set(track.id, made);
      pruneUrls();
      return made;
    })().finally(() => {
      if (inflight.get(track.id) === entry) inflight.delete(track.id);
    });
    inflight.set(track.id, entry);
    return entry.promise;
  }

  // Prefetches the next two songs sequentially (+1 first, then +2) so the next track finishes sooner.
  async function prefetch() {
    const gen = ++prefetchGen;
    const n = state.order.length;
    if (n < 2) return;
    const seen = new Set([state.order[state.index]]);
    for (const d of [1, 2]) {
      if (gen !== prefetchGen) return;
      const id = state.order[(state.index + d) % n];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const track = state.tracks.get(id);
      if (!track || urls.has(id)) continue;
      try {
        await url(track);
        if (gen === prefetchGen) onChange('ready');
      } catch (error) {
        if (error.name === 'AbortError') return;
        if (error instanceof SignInNeeded) return;
        log(`Couldn't get “${track.title}” ready: ${error.message}`);
      }
    }
  }

  function handlePlayError(track, why, error) {
    awaiting = false;
    state.playing = false;
    state.loading = false;
    if (error instanceof SignInNeeded) state.problem = { message: 'Sign in to Google to play songs that aren’t on this phone', signIn: true };
    else if (error.name === 'NotAllowedError') state.problem = { message: 'Tap play to start' };
    else state.problem = { message: navigator.onLine === false ? 'No connection, and this song isn’t on this phone' : `Couldn't play “${track.title}”: ${error.message}` };
    log(`Couldn't start “${track.title}”${why ? ` (${why})` : ''}: ${error.name} ${error.message}`);
    changed(false);
  }

  async function start(at = 0, why = '') {
    const track = current();
    if (!track) return;
    const mine = ++attempt;
    prefetchGen++;
    state.problem = null;

    const cachedSrc = urls.get(track.id);
    if (cachedSrc) {
      // Fast path: already in memory, so start audio synchronously inside the tap gesture.
      abortExcept(nearbyIds([0, 1, 2]));
      state.loading = false;
      awaiting = false;
      if (audio.src !== cachedSrc) audio.src = cachedSrc;
      if (at) audio.currentTime = at;
      listened = 0; lastTime = at; counted = false;
      const playPromise = audio.play();
      changed(true);
      try {
        await playPromise;
        if (mine !== attempt) return;
        state.resumeAt = 0;
        log(`Playing “${track.title}”${why ? ` (${why})` : ''}`);
        session(track);
        prefetch();
      } catch (error) {
        if (mine !== attempt) return;
        handlePlayError(track, why, error);
      }
      return;
    }

    // Cancel competing downloads and begin fetching/reading BEFORE rendering so I/O overlaps with UI work.
    abortExcept(new Set([track.id]));
    const pending = url(track);
    state.loading = true;
    awaiting = true;
    changed(true);
    try {
      const src = await pending;
      if (mine !== attempt) return;
      awaiting = false;
      if (audio.src !== src) audio.src = src;
      if (at) audio.currentTime = at;
      listened = 0; lastTime = at; counted = false;
      await audio.play();
      if (mine !== attempt) return;
      state.resumeAt = 0;
      state.loading = false;
      log(`Playing “${track.title}”${why ? ` (${why})` : ''}`);
      session(track);
      changed(false);
      prefetch();
    } catch (error) {
      if (mine !== attempt) return;
      handlePlayError(track, why, error);
    }
  }

  function session(track) {
    const ms = navigator.mediaSession;
    if (!ms) return;
    ms.metadata = new MediaMetadata({ title: track.title, artist: track.byline, album: track.song || '', artwork: artwork(track) });
    // iOS shows ±10 s buttons instead of Previous/Next unless the seek actions are cleared.
    const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
    set('seekbackward', null);
    set('seekforward', null);
    set('play', () => api.toggle(true));
    set('pause', () => api.toggle(false));
    set('nexttrack', () => api.next('lock screen'));
    set('previoustrack', () => api.previous('lock screen'));
    set('seekto', (d) => d.seekTime !== undefined && api.seek(d.seekTime));
  }

  function position() {
    try {
      if (audio.duration > 0 && Number.isFinite(audio.duration))
        navigator.mediaSession?.setPositionState?.({ duration: audio.duration, position: Math.min(audio.currentTime, audio.duration), playbackRate: 1 });
    } catch {}
  }

  audio.addEventListener('play', () => { state.playing = true; changed(false); });
  audio.addEventListener('pause', () => { state.playing = false; changed(true); });
  audio.addEventListener('loadedmetadata', position);
  let saveTimer = null;
  audio.addEventListener('timeupdate', () => {
    const t = audio.currentTime, step = t - lastTime;
    lastTime = t;
    // While another song loads, the old one may still be playing: don't count it toward the new one.
    if (!audio.paused && !awaiting && step > 0 && step < 2) listened += step;
    if (!counted && !awaiting && listened >= playThreshold(audio.duration)) { counted = true; const track = current(); if (track) onPlayed(track); }
    onChange('time');
    if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; remember(); }, 5000);
  });
  audio.addEventListener('ended', () => {
    if (awaiting) return; // a song was already chosen and starts when it arrives
    if (state.repeat === 'one') { start(0, 'repeat'); return; }
    if (state.index + 1 >= state.order.length && state.repeat === 'off') { state.playing = false; changed(true); return; }
    api.next('next song');
  });
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    log(`Audio error ${audio.error?.code || ''} on “${current()?.title}”`);
  });
  window.addEventListener('pagehide', remember);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') remember(); });

  const api = {
    audio,
    state,
    current,
    // Replace the known songs (after a refresh). The queue keeps the songs that still exist.
    setTracks(tracks, { silent = false } = {}) {
      state.tracks = new Map(tracks.map((t) => [t.id, t]));
      const live = (ids) => ids.filter((id) => state.tracks.has(id));
      const was = state.order[state.index];
      state.order = live(state.order);
      state.original = live(state.original);
      const at = state.order.indexOf(was);
      state.index = at >= 0 ? at : Math.min(state.index, Math.max(0, state.order.length - 1));
      if (!silent) changed(true);
    },
    // Play a list, starting at one of its songs.
    playList(ids, startId, { shuffle = state.shuffle } = {}) {
      state.original = [...ids];
      state.shuffle = shuffle;
      const first = startId ?? (shuffle ? ids[Math.floor(Math.random() * ids.length)] : ids[0]);
      state.order = shuffle ? shuffled(ids, first) : [...ids];
      state.index = Math.max(0, state.order.indexOf(first));
      start(0, 'chosen');
    },
    toggle(play) {
      const want = play ?? audio.paused;
      if (!want) { audio.pause(); return; }
      if (audio.src && !state.problem) { audio.play().catch(() => start(audio.currentTime || state.resumeAt)); return; }
      start(state.resumeAt || audio.currentTime || 0, 'resumed');
    },
    next(why = 'Next') {
      if (!state.order.length) return;
      state.index = (state.index + 1) % state.order.length;
      start(0, why);
    },
    previous(why = 'Previous') {
      if (audio.currentTime > 3) { audio.currentTime = 0; return; }
      if (!state.order.length) return;
      state.index = (state.index - 1 + state.order.length) % state.order.length;
      start(0, why);
    },
    jump(id) {
      const at = state.order.indexOf(id);
      if (at >= 0) { state.index = at; start(0, 'up next'); }
    },
    seek(t) { if (Number.isFinite(t)) { audio.currentTime = t; lastTime = t; position(); } },
    setShuffle(on) {
      const id = state.order[state.index];
      state.shuffle = on;
      state.order = on ? shuffled(state.original.length ? state.original : state.order, id) : (state.original.length ? [...state.original] : state.order);
      state.index = Math.max(0, state.order.indexOf(id));
      abortExcept(nearbyIds([0, 1, 2]));
      changed(true);
      prefetch();
    },
    cycleRepeat() { state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat]; changed(true); },
    upNext(n = 30) { return state.order.slice(state.index + 1, state.index + 1 + n).map((id) => state.tracks.get(id)).filter(Boolean); },
    ready: (id) => urls.has(id),
    // Pre-warms a song already known to be offline (zero network) so tapping Resume is instant.
    warm(track) { if (track && !urls.has(track.id) && !inflight.has(track.id)) url(track).catch(() => {}); },
    // The song `delta` places away in the queue, wrapping around.
    peek(delta) { const n = state.order.length; return n ? state.tracks.get(state.order[(state.index + delta + n) % n]) : null; },
    refreshSession() { const t = current(); if (t && state.playing) session(t); },
  };
  return api;
}
