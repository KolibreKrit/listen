// The queue and the audio elements. Knows nothing about the page; the app gives it a way to get
// a song's audio (`source`, and optionally `streamSource` for progressive MP3 streaming) and hears
// about changes through `onChange` and `onPlayed`.
import { store } from './store.js';
import { playThreshold } from './library.js';
import { createQueue } from './queue.js';
import { SignInNeeded } from './drive.js';

// Use standard MediaSource (Chromium/Firefox/Android). Avoid ManagedMediaSource on Safari/iOS,
// where managed buffers can evict appended audio unpredictably and disableRemotePlayback breaks AirPlay.
const canStreamMp3 = () => typeof MediaSource !== 'undefined'
  && typeof MediaSource.isTypeSupported === 'function'
  && MediaSource.isTypeSupported('audio/mpeg');
const MAX_STREAM_BYTES = 50 * 1024 * 1024;
const SOURCE_OPEN_TIMEOUT = 5_000;

export function createPlayer({ source, streamSource, onChange, onPlayed, log, artwork }) {
  let audio = new Audio();
  let standby = new Audio();
  audio.preload = 'auto';
  standby.preload = 'auto';

  const saved = store.get('player', {});
  const queue = createQueue(saved);
  const savedTime = store.get('playerTime', null);
  const initialId = queue.peek(0);
  const initialResumeAt = savedTime && typeof savedTime === 'object'
    ? (savedTime.id === initialId && Number.isFinite(savedTime.time) ? savedTime.time : 0)
    : (typeof savedTime === 'number' && Number.isFinite(savedTime) ? savedTime : (saved.time || 0));

  const state = {
    tracks: new Map(),               // id → track
    get shuffle() { return queue.shuffle; },
    repeat: ['off', 'all', 'one'].includes(saved.repeat) ? saved.repeat : 'off',
    playing: false,
    loading: false,
    problem: null,                   // { message, signIn? }
    resumeAt: initialResumeAt,
  };
  const urls = new Map();            // id → object URL for nearby songs
  const inflight = new Map();        // id → { promise, controller } for active downloads
  let activeStream = null;           // { controller, msUrl } for an in-progress MSE stream
  let activeMsUrl = null;            // MediaSource object URL currently bound to `audio`
  let listened = 0, lastTime = 0, counted = false, attempt = 0, prefetchGen = 0;
  let playSession = 0;               // logical playback selection counter (preserved across recovery)
  let recoveredSession = -1;         // at most one automatic blob recovery per playSession
  let awaiting = false;              // the chosen song is still on its way, and `audio` holds the one before it
  let pendingAt = 0;                 // requested start position while `awaiting`
  let saveTimer = null;

  const current = () => state.tracks.get(queue.peek(0)) || null;
  const rememberQueue = () => store.set('player', { ...queue.save(), repeat: state.repeat });
  const rememberTime = () => {
    const id = queue.peek(0) || null;
    if (!id) { store.set('playerTime', null); return; }
    // While awaiting a newly chosen song, `audio` still holds the previous song's position.
    const t = awaiting ? pendingAt : (audio.currentTime || state.resumeAt || 0);
    store.set('playerTime', { id, time: Number.isFinite(t) ? t : 0 });
  };
  const rememberAll = () => { rememberQueue(); rememberTime(); };
  const changed = (persist = true) => { if (persist) rememberAll(); onChange(); };

  const nearbyIds = (offsets = [-1, 0, 1, 2]) => new Set(offsets.map((d) => queue.peek(d)).filter(Boolean));

  function clearStandby() {
    if (!standby.src) return;
    standby.pause();
    standby.removeAttribute('src');
    standby.load();
  }

  function primeStandby() {
    const nextId = queue.peek(1);
    const nextUrl = nextId && nextId !== queue.peek(0) ? urls.get(nextId) : null;
    if (!nextUrl) {
      if (standby.src && !urls.has(nextId)) clearStandby();
      return;
    }
    if (standby.src !== nextUrl) {
      standby.src = nextUrl;
      standby.load();
    }
  }

  function releaseMsUrl() {
    if (!activeMsUrl) return;
    if (audio.src === activeMsUrl) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    URL.revokeObjectURL(activeMsUrl);
    activeMsUrl = null;
  }

  function stopStream() {
    if (!activeStream) return;
    const { controller, msUrl } = activeStream;
    activeStream = null;
    controller.abort();
    if (msUrl && msUrl !== activeMsUrl) URL.revokeObjectURL(msUrl);
  }

  function pruneUrls() {
    const keep = nearbyIds([-1, 0, 1, 2]);
    for (const [id, u] of urls) {
      if (!keep.has(id) && u !== audio.src) {
        if (standby.src === u) clearStandby();
        URL.revokeObjectURL(u);
        urls.delete(id);
      }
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

  // Safely sets currentTime even when metadata hasn't loaded yet (avoids iOS Safari InvalidStateError).
  function seekWhenReady(el, at, mine) {
    if (!(at > 0)) return;
    const apply = () => {
      if (mine !== attempt || el !== audio) return;
      const target = Number.isFinite(el.duration) && el.duration > 0 ? Math.min(at, el.duration) : at;
      try { el.currentTime = target; } catch {}
    };
    if (el.readyState >= 1) apply();
    else el.addEventListener('loadedmetadata', apply, { once: true });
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

  // Prefetches the next two songs sequentially (+1 first, then +2) so the next track finishes sooner,
  // and pre-decodes +1 in the standby <audio> element for near-instant handoff.
  async function prefetch() {
    const gen = ++prefetchGen;
    const seen = new Set([queue.peek(0)]);
    for (const d of [1, 2]) {
      if (gen !== prefetchGen) return;
      const id = queue.peek(d);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const track = state.tracks.get(id);
      if (!track) continue;
      if (urls.has(id)) {
        if (d === 1) primeStandby();
        continue;
      }
      try {
        await url(track);
        if (gen === prefetchGen && d === 1) primeStandby();
      } catch (error) {
        if (error.name === 'AbortError') return;
        if (error instanceof SignInNeeded) return;
        log(`Couldn't get “${track.title}” ready: ${error.message}`);
      }
    }
  }

  // After the order changes: stop downloads that are no longer close, save, and get the new next song ready.
  function reordered() {
    abortExcept(nearbyIds([0, 1, 2]));
    primeStandby();
    changed(true);
    if (audio.src && !awaiting) prefetch(); // otherwise start() does it once the song plays
  }

  function recoverEvictedUrl(track, why) {
    if (!track || recoveredSession === playSession) return false;
    const stale = urls.get(track.id);
    if (!stale || audio.src !== stale) return false;
    recoveredSession = playSession;
    urls.delete(track.id);
    if (standby.src === stale) clearStandby();
    URL.revokeObjectURL(stale);
    log(`Refreshing audio URL for “${track.title}”`);
    start(lastTime || state.resumeAt || 0, why || 'recovered', { preserveProgress: true });
    return true;
  }

  function handlePlayError(track, why, error) {
    if (error.name === 'NotSupportedError' && recoverEvictedUrl(track, why)) return;
    awaiting = false;
    state.playing = false;
    state.loading = false;
    if (error instanceof SignInNeeded) state.problem = { message: 'Sign in to Google to play this song', signIn: true };
    else if (error.name === 'NotAllowedError') state.problem = { message: 'Tap play to start' };
    else if (error.name === 'NotSupportedError') state.problem = { message: 'This browser can’t play this file' };
    else state.problem = { message: navigator.onLine === false ? 'No connection, and this song isn’t downloaded' : `Couldn’t play this song: ${error.message}` };
    log(`Couldn't start “${track.title}”${why ? ` (${why})` : ''}: ${error.name} ${error.message}`);
    changed(false);
  }

  // Progressive MP3 streaming via standard MediaSource so uncached tracks start before the full
  // file downloads, while still assembling the complete Blob to save offline.
  // Returns { status: 'ok' | 'aborted' | 'fallback', resumeAt?: number }.
  async function startStreaming(track, why, mine, preserveProgress) {
    const controller = new AbortController();
    const { signal } = controller;
    // Register controller BEFORE awaiting network so skipping during headers aborts immediately.
    const streamEntry = { controller, msUrl: null };
    activeStream = streamEntry;

    let streamDesc;
    try {
      streamDesc = await streamSource(track, signal);
    } catch (error) {
      if (activeStream === streamEntry) activeStream = null;
      if (signal.aborted || mine !== attempt) return { status: 'aborted' };
      if (error instanceof SignInNeeded) throw error;
      return { status: 'fallback', resumeAt: 0 };
    }
    if (signal.aborted || mine !== attempt) {
      streamDesc?.response?.body?.cancel?.().catch(() => {});
      streamDesc?.onAbort?.();
      if (activeStream === streamEntry) activeStream = null;
      return { status: 'aborted' };
    }
    if (!streamDesc || !streamDesc.response?.body) {
      streamDesc?.onAbort?.();
      if (activeStream === streamEntry) activeStream = null;
      return { status: 'fallback', resumeAt: 0 };
    }

    const { response, onComplete, onAbort } = streamDesc;
    let ms, msUrl;
    try {
      ms = new MediaSource();
      msUrl = URL.createObjectURL(ms);
    } catch {
      response.body.cancel().catch(() => {});
      onAbort?.();
      if (activeStream === streamEntry) activeStream = null;
      return { status: 'fallback', resumeAt: 0 };
    }
    streamEntry.msUrl = msUrl;

    const chunks = [];
    let totalBytes = 0;
    let reader = null;
    let finished = false;
    let playRequested = false;
    let playConfirmed = false;
    let playPromise = null;

    try {
      const opened = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('MediaSource open timeout')), SOURCE_OPEN_TIMEOUT);
        const onOpen = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); reject(new Error('MediaSource closed')); };
        const onSig = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
        const cleanup = () => {
          clearTimeout(timer);
          ms.removeEventListener('sourceopen', onOpen);
          ms.removeEventListener('sourceclose', onClose);
          signal.removeEventListener('abort', onSig);
        };
        ms.addEventListener('sourceopen', onOpen, { once: true });
        ms.addEventListener('sourceclose', onClose, { once: true });
        signal.addEventListener('abort', onSig, { once: true });
      });

      awaiting = false;
      releaseMsUrl();
      audio.src = msUrl;
      activeMsUrl = msUrl;
      if (!preserveProgress) { listened = 0; counted = false; }
      lastTime = 0;
      await opened;
      if (mine !== attempt || signal.aborted) return { status: 'aborted' };

      const sb = ms.addSourceBuffer('audio/mpeg');
      const waitUpdate = () => new Promise((resolve, reject) => {
        if (!sb.updating) { resolve(); return; }
        const done = () => { cleanup(); resolve(); };
        const err = () => { cleanup(); reject(new Error('SourceBuffer error')); };
        const abort = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
        const cleanup = () => {
          sb.removeEventListener('updateend', done);
          sb.removeEventListener('error', err);
          signal.removeEventListener('abort', abort);
        };
        sb.addEventListener('updateend', done, { once: true });
        sb.addEventListener('error', err, { once: true });
        signal.addEventListener('abort', abort, { once: true });
      });

      reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (mine !== attempt || signal.aborted) return { status: 'aborted' };
        if (done) break;
        if (!value?.byteLength) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_STREAM_BYTES) throw new Error('Track exceeds streaming buffer limit');
        chunks.push(value);
        await waitUpdate();
        if (mine !== attempt || signal.aborted) return { status: 'aborted' };
        if (ms.readyState !== 'open') throw new Error('MediaSource closed');
        sb.appendBuffer(value);
        await waitUpdate();
        if (!playRequested && mine === attempt && !signal.aborted) {
          playRequested = true;
          playPromise = audio.play();
          playPromise.then(() => {
            if (mine !== attempt || signal.aborted) return;
            playConfirmed = true;
            state.resumeAt = 0;
            state.loading = false;
            log(`Streaming “${track.title}”${why ? ` (${why})` : ''}`);
            session(track);
            changed(false);
          }, (error) => {
            if (mine !== attempt || signal.aborted) return;
            if (error.name === 'NotAllowedError') handlePlayError(track, why, error);
          });
        }
      }
      if (mine !== attempt || signal.aborted) return { status: 'aborted' };
      if (!totalBytes) throw new Error('Empty audio stream');

      await waitUpdate();
      if (ms.readyState === 'open') ms.endOfStream();
      if (playPromise) {
        try {
          await playPromise;
        } catch (error) {
          if (mine !== attempt || signal.aborted) return { status: 'aborted' };
          if (error.name === 'NotAllowedError') {
            finished = true;
            const blob = new Blob(chunks, { type: 'audio/mpeg' });
            if (!urls.has(track.id)) { urls.set(track.id, URL.createObjectURL(blob)); pruneUrls(); }
            onComplete?.(blob);
            return { status: 'ok' };
          }
          throw error;
        }
      }
      if (mine !== attempt || signal.aborted) return { status: 'aborted' };

      finished = true;
      const blob = new Blob(chunks, { type: 'audio/mpeg' });
      if (!urls.has(track.id)) {
        urls.set(track.id, URL.createObjectURL(blob));
        pruneUrls();
      }
      onComplete?.(blob);
      prefetch();
      return { status: 'ok' };
    } catch (error) {
      if (mine !== attempt || signal.aborted) return { status: 'aborted' };
      // Detach the failed MediaSource cleanly and let the Blob path resume from the last position.
      const resumeAt = playConfirmed && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (activeMsUrl === msUrl) releaseMsUrl();
      return { status: 'fallback', resumeAt };
    } finally {
      if (!finished) {
        reader?.cancel().catch(() => {});
        onAbort?.();
      }
      if (activeStream === streamEntry) activeStream = null;
      if (audio.src !== msUrl) {
        if (activeMsUrl === msUrl) activeMsUrl = null;
        URL.revokeObjectURL(msUrl);
      }
    }
  }

  async function start(at = 0, why = '', { preserveProgress = false } = {}) {
    const track = current();
    if (!track) return;
    const mine = ++attempt;
    if (!preserveProgress) playSession++;
    prefetchGen++;
    stopStream();
    state.problem = null;
    pendingAt = at;

    const cachedSrc = urls.get(track.id);
    if (cachedSrc) {
      // Fast path: already in memory, so start audio synchronously inside the tap gesture.
      abortExcept(nearbyIds([0, 1, 2]));
      state.loading = false;
      awaiting = false;
      if (!preserveProgress) { listened = 0; counted = false; }
      lastTime = at;

      // If standby already pre-decoded this exact URL, swap it in for instant playback.
      let swapped = false;
      if (at === 0 && standby.src === cachedSrc && standby.readyState >= 2) {
        releaseMsUrl();
        audio.pause();
        const prev = audio;
        audio = standby;
        standby = prev;
        try { audio.currentTime = 0; } catch {}
        swapped = true;
      } else {
        if (audio.src !== cachedSrc) { releaseMsUrl(); audio.src = cachedSrc; }
        seekWhenReady(audio, at, mine);
      }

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
        // On iOS lock-screen auto-advance, a swapped standby element may lack gesture blessing;
        // fall back seamlessly to the previously blessed audio element.
        if (swapped && error.name === 'NotAllowedError') {
          const prev = audio;
          audio = standby;
          standby = prev;
          if (audio.src !== cachedSrc) { releaseMsUrl(); audio.src = cachedSrc; }
          seekWhenReady(audio, at, mine);
          try {
            await audio.play();
            if (mine !== attempt) return;
            state.resumeAt = 0;
            log(`Playing “${track.title}”${why ? ` (${why})` : ''}`);
            session(track);
            prefetch();
            return;
          } catch (retryError) {
            if (mine !== attempt) return;
            handlePlayError(track, why, retryError);
            return;
          }
        }
        handlePlayError(track, why, error);
      }
      return;
    }

    // Cancel competing downloads and begin fetching/reading BEFORE rendering so I/O overlaps with UI work.
    abortExcept(new Set([track.id]));
    state.loading = true;
    awaiting = true;

    const isMp3 = track.mimeType === 'audio/mpeg' || /\.mp3$/i.test(track.name);
    let resumePos = at;
    if (at === 0 && streamSource && isMp3 && canStreamMp3() && !(track.bytes > MAX_STREAM_BYTES)) {
      changed(true);
      try {
        const res = await startStreaming(track, why, mine, preserveProgress);
        if (res.status === 'ok' || res.status === 'aborted' || mine !== attempt) return;
        resumePos = res.resumeAt || 0;
        pendingAt = resumePos;
        awaiting = true;
        state.loading = true;
        changed(false);
      } catch (error) {
        if (mine !== attempt) return;
        handlePlayError(track, why, error);
        return;
      }
    } else {
      const pending = url(track);
      changed(true);
      try {
        const src = await pending;
        if (mine !== attempt) return;
        awaiting = false;
        if (audio.src !== src) { releaseMsUrl(); audio.src = src; }
        seekWhenReady(audio, at, mine);
        if (!preserveProgress) { listened = 0; counted = false; }
        lastTime = at;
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
      return;
    }

    // Fallback Blob path after streaming declined or failed mid-stream.
    try {
      const src = await url(track);
      if (mine !== attempt) return;
      awaiting = false;
      if (audio.src !== src) { releaseMsUrl(); audio.src = src; }
      seekWhenReady(audio, resumePos, mine);
      if (!preserveProgress && resumePos === 0) { listened = 0; counted = false; }
      lastTime = resumePos;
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

  function bindAudioEvents(el) {
    el.addEventListener('play', () => { if (el !== audio) return; state.playing = true; changed(false); });
    el.addEventListener('pause', () => { if (el !== audio) return; state.playing = false; rememberTime(); onChange(); });
    el.addEventListener('loadedmetadata', () => { if (el === audio) position(); });
    el.addEventListener('timeupdate', () => {
      if (el !== audio) return;
      const t = audio.currentTime, step = t - lastTime;
      lastTime = t;
      // While another song loads, the old one may still be playing: don't count it toward the new one.
      if (!audio.paused && !awaiting && step > 0 && step < 2) listened += step;
      if (!counted && !awaiting && listened >= playThreshold(audio.duration)) { counted = true; const track = current(); if (track) onPlayed(track); }
      onChange('time');
      if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; rememberTime(); }, 5000);
    });
    el.addEventListener('ended', () => {
      if (el !== audio || awaiting) return; // a song was already chosen and starts when it arrives
      if (state.repeat === 'one') { start(0, 'repeat'); return; }
      if (!queue.upNext(1).length && state.repeat === 'off') { state.playing = false; rememberTime(); onChange(); return; }
      api.next('next song');
    });
    el.addEventListener('error', () => {
      if (el !== audio || !audio.src) return;
      const track = current();
      log(`Audio error ${audio.error?.code || ''} on “${track?.title}”`);
      if (track && state.playing && !awaiting) recoverEvictedUrl(track, 'recovered');
    });
  }
  bindAudioEvents(audio);
  bindAudioEvents(standby);

  window.addEventListener('pagehide', rememberTime);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') rememberTime(); });

  const api = {
    get audio() { return audio; },
    state,
    current,
    // Replace the known songs (after a refresh). The queue keeps the songs that still exist, and a
    // song that doesn't stops playing.
    setTracks(tracks, { silent = false } = {}) {
      state.tracks = new Map(tracks.map((t) => [t.id, t]));
      const was = queue.peek(0);
      queue.keep((id) => state.tracks.has(id));
      if (was && queue.peek(0) !== was) {
        attempt++;
        prefetchGen++;
        stopStream();
        releaseMsUrl();
        abortExcept(new Set());
        clearStandby();
        audio.pause();
        audio.removeAttribute('src');
        Object.assign(state, { playing: false, loading: false, problem: null, resumeAt: 0 });
        awaiting = false;
        pendingAt = 0;
      }
      if (!silent) changed(true);
    },
    // Play a list, starting at one of its songs. Songs queued by hand come right after that one.
    playList(ids, startId, { shuffle = queue.shuffle } = {}) {
      queue.play(ids, startId, shuffle);
      start(0, 'chosen');
    },
    // Queue a song: right after this one (`next`), or after the songs already queued.
    enqueue(id, next) {
      const added = queue.add(id, next);
      if (added) reordered();
      return added;
    },
    dequeue(id) { queue.remove(id); reordered(); },
    moveAfter(id, anchor) { queue.move(id, anchor); reordered(); },
    toggle(play) {
      const want = play ?? audio.paused;
      if (!want) { audio.pause(); return; }
      if (audio.ended && queue.upNext(1).length) { api.next('resumed'); return; } // a song was queued after the last one finished
      if (audio.src && !state.problem) {
        audio.play().catch((err) => {
          if (err.name === 'NotSupportedError' && recoverEvictedUrl(current(), 'resumed')) return;
          start(audio.currentTime || state.resumeAt, 'resumed', { preserveProgress: true });
        });
        return;
      }
      start(state.resumeAt || audio.currentTime || 0, 'resumed', { preserveProgress: !!audio.src });
    },
    next(why = 'Next') {
      if (!queue.order.length) return;
      queue.next();
      start(0, why);
    },
    // Goes back to the start of the song first, unless `skip` says to go straight to the one before.
    previous(why = 'Previous', { skip = false } = {}) {
      if (!skip && audio.currentTime > 3) { audio.currentTime = 0; return; }
      if (!queue.order.length) return;
      queue.previous();
      start(0, why);
    },
    jump(id) {
      if (queue.jump(id)) start(0, 'up next');
    },
    seek(t) { if (Number.isFinite(t)) { audio.currentTime = t; lastTime = t; position(); } },
    setShuffle(on) {
      queue.setShuffle(on);
      reordered();
    },
    cycleRepeat() { state.repeat = { off: 'all', all: 'one', one: 'off' }[state.repeat]; changed(true); },
    upNext(n) { return queue.upNext(n).map((id) => state.tracks.get(id)).filter(Boolean); },
    upNextCount: () => queue.upNext().length,
    // Pre-warms a song already known to be offline (zero network) so tapping Resume is instant.
    warm(track) { if (track && !urls.has(track.id) && !inflight.has(track.id)) url(track).catch(() => {}); },
    // The song `delta` places away in the queue, wrapping around.
    peek(delta) { return state.tracks.get(queue.peek(delta)) || null; },
    refreshSession() { const t = current(); if (t && state.playing) session(t); },
  };
  return api;
}
