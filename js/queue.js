// The play order: which song is on, what comes next, and what the listener queued by hand.
// Pure state, no audio and no DOM. A song is in the order once, so queueing one that's further
// down moves it.
import { shuffled } from './library.js';

export function createQueue(saved = {}) {
  const q = {
    order: saved.order || [],       // ids in play order
    original: saved.original || [], // ids before shuffling
    index: saved.index || 0,
    queued: saved.queued || 0,      // how many songs right after the current one were queued by hand
    shuffle: !!saved.shuffle,
  };
  const current = () => q.order[q.index];
  const queuedIds = () => q.order.slice(q.index + 1, q.index + 1 + q.queued);

  function take(id) {
    const at = q.order.indexOf(id);
    if (at < 0) return;
    q.order.splice(at, 1);
    if (at < q.index) q.index--;
    else if (at <= q.index + q.queued) q.queued--;
  }

  // Makes `list` the order with `id` on and the queued songs right after it.
  function arrange(list, id, queued) {
    const rest = list.filter((x) => x === id || !queued.includes(x));
    q.index = Math.max(0, rest.indexOf(id));
    q.queued = queued.length;
    q.order = [...rest.slice(0, q.index + 1), ...queued, ...rest.slice(q.index + 1)];
  }

  return Object.assign(q, {
    save: () => ({ order: q.order, original: q.original, index: q.index, queued: q.queued, shuffle: q.shuffle }),

    // Keeps only the songs that still exist.
    keep(exists) {
      const was = current();
      const queued = queuedIds().filter(exists);
      q.order = q.order.filter(exists);
      q.original = q.original.filter(exists);
      const at = q.order.indexOf(was);
      q.index = at >= 0 ? at : Math.min(q.index, Math.max(0, q.order.length - 1));
      q.queued = at >= 0 ? queued.length : 0;
    },

    // Starts a list at one of its songs. Songs queued by hand still come right after it.
    play(ids, first, shuffle) {
      const queued = queuedIds().filter((id) => id !== first);
      q.original = [...ids];
      q.shuffle = shuffle;
      arrange(shuffle ? shuffled(ids, first) : ids, first, queued);
    },

    // Play next puts a song right after the current one; otherwise it goes after the songs already
    // queued and before the rest of the list. False if it's the song that's on.
    add(id, next) {
      if (id === current()) return false;
      take(id);
      q.order.splice(q.index + 1 + (next ? 0 : q.queued), 0, id);
      q.queued++;
      return true;
    },

    remove(id) {
      if (id === current()) return;
      take(id);
      q.original = q.original.filter((x) => x !== id);
    },

    // Puts an upcoming song right after `anchor`, or first if `anchor` is null. The current song
    // can have moved on during a drag: an anchor that has already played means first.
    move(id, anchor) {
      const from = q.order.indexOf(id);
      if (from <= q.index || id === anchor) return;
      const wasQueued = from <= q.index + q.queued;
      take(id);
      const to = Math.max(q.index, anchor ? q.order.indexOf(anchor) : q.index) - q.index; // places after the current song
      q.order.splice(q.index + 1 + to, 0, id);
      if (to < q.queued || (wasQueued && to === q.queued)) q.queued++;
    },

    next() { q.index = (q.index + 1) % q.order.length; q.queued = Math.max(0, q.queued - 1); },
    previous() {
      q.index = (q.index - 1 + q.order.length) % q.order.length;
      q.queued = q.queued && q.index < q.order.length - 1 ? q.queued + 1 : 0; // the song that was on comes before them now
    },
    jump(id) {
      const at = q.order.indexOf(id);
      if (at < 0) return false;
      q.queued = at > q.index ? Math.max(0, q.queued - (at - q.index)) : 0;
      q.index = at;
      return true;
    },

    setShuffle(on) {
      const id = current();
      if (on === q.shuffle || !id) { q.shuffle = on; return; }
      const queued = queuedIds();
      q.shuffle = on;
      if (on) {
        q.original = [...q.order];
        arrange(shuffled(q.order, id), id, queued);
        return;
      }
      let list = q.original;
      if (!list.includes(id)) { // a song queued from elsewhere: carry on from the last song of the list
        const before = q.order.slice(0, q.index).reverse().find((x) => list.includes(x));
        const at = before === undefined ? 0 : list.indexOf(before) + 1;
        list = [...list.slice(0, at), id, ...list.slice(at)];
      }
      arrange(list, id, queued);
    },

    peek(delta) { const n = q.order.length; return n ? q.order[((q.index + delta) % n + n) % n] : undefined; },
    upNext: (n = Infinity) => q.order.slice(q.index + 1, q.index + 1 + n),
  });
}
