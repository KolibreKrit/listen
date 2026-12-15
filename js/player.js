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
  let listened = 0, lastTime = 0, counted = false, attempt = 0;

  const current = () => state.tracks.get(state.order[state.index]) || null;
  const remember = () => store.set('player', { order: state.order, original: state.original, index: state.index,
    shuffle: state.shuffle, repeat: state.repeat, time: audio.currentTime || state.resumeAt || 0 });
  const changed = () => { remember(); onChange(); };

  // Object URLs for the current song and the next two; older ones are released.
  async function url(track) {
    if (urls.has(track.id)) return urls.get(track.id);
    const blob = await source(track);
    const made = URL.createObjectURL(blob);
    urls.set(track.id, made);
    const keep = new Set([-1, 0, 1, 2].map((d) => state.order[state.index + d]).filter(Boolean));
    for (const [id, u] of urls) if (!keep.has(id)) { URL.revokeObjectURL(u); urls.delete(id); }
    return made;
  }

  function prefetch() {
    for (const d of [1, 2]) {
      const id = state.order[(state.index + d) % state.order.length];
      const track = state.tracks.get(id);
      if (track && !urls.has(id)) url(track).catch((error) => {
        if (!(error instanceof SignInNeeded)) log(`Couldn't get “${track.title}” ready: ${error.message}`);
      });
    }
  }

  async function start(at = 0, why = '') {
    const track = current();
    if (!track) return;
    const mine = ++attempt;
    state.loading = true; state.problem = null; changed();
    try {
      const src = await url(track);
      if (mine !== attempt) return;
      if (audio.src !== src) audio.src = src;
      if (at) audio.currentTime = at;
      listened = 0; lastTime = at; counted = false;
      await audio.play();
      state.resumeAt = 0;
      log(`Playing “${track.title}”${why ? ` (${why})` : ''}`);
      session(track);
      prefetch();
    } catch (error) {
      if (mine !== attempt) return;
      state.playing = false;
      if (error instanceof SignInNeeded) state.problem = { message: 'Sign in to Google to play songs that aren’t on this phone', signIn: true };
      else if (error.name === 'NotAllowedError') state.problem = { message: 'Tap play to start' };
      else state.problem = { message: navigator.onLine === false ? 'No connection, and this song isn’t on this phone' : `Couldn't play “${track.title}”: ${error.message}` };
      log(`Couldn't start “${track.title}”${why ? ` (${why})` : ''}: ${error.name} ${error.message}`);
    } finally {
      if (mine === attempt) { state.loading = false; changed(); }
    }
  }

  function session(track) {
    const ms = navigator.mediaSession;
    if (!ms) return;
    ms.metadata = new MediaMetadata({ title: track.title, artist: track.artist, album: track.song || '', artwork: artwork(track) });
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

  audio.addEventListener('play', () => { state.playing = true; changed(); });
  audio.addEventListener('pause', () => { state.playing = false; changed(); });
  audio.addEventListener('loadedmetadata', position);
  audio.addEventListener('timeupdate', () => {
    const t = audio.currentTime, step = t - lastTime;
    lastTime = t;
    if (!audio.paused && step > 0 && step < 2) listened += step;
    if (!counted && listened >= playThreshold(audio.duration)) { counted = true; const track = current(); if (track) onPlayed(track); }
    onChange('time');
  });
  audio.addEventListener('ended', () => {
    if (state.repeat === 'one') { start(0, 'repeat'); return; }
    if (state.index + 1 >= state.order.length && state.repeat === 'off') { state.playing = false; changed(); return; }
    api.next('next song');
  });
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    log(`Audio error ${audio.error?.code || ''} on “${current()?.title}”`);
  });
  let saveTimer = null;
  audio.addEventListener('timeupdate', () => { if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; remember(); }, 5000); });

  const api = {
    audio,
    state,
    current,
    // Replace the known songs (after a refresh). The queue keeps the songs that still exist.
    setTracks(tracks) {
      state.tracks = new Map(tracks.map((t) => [t.id, t]));
      const live = (ids) => ids.filter((id) => state.tracks.has(id));
      const was = state.order[state.index];
      state.order = live(state.order);
      state.original = live(state.original);
      const at = state.order.indexOf(was);
      state.index = at >= 0 ? at : Math.min(state.index, Math.max(0, state.order.length - 1));
      changed();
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
      changed();
      prefetch();
    },
    cycleRepeat() { state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat]; changed(); },
    upNext(n = 30) { return state.order.slice(state.index + 1, state.index + 1 + n).map((id) => state.tracks.get(id)).filter(Boolean); },
    ready: (id) => urls.has(id),
    // The song `delta` places away in the queue, wrapping around.
    peek(delta) { const n = state.order.length; return n ? state.tracks.get(state.order[(state.index + delta + n) % n]) : null; },
    refreshSession() { const t = current(); if (t && state.playing) session(t); },
  };
  return api;
}
