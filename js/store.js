// localStorage that never throws (private windows, blocked storage) and stores JSON.
// The demo (?demo) keeps its own copy of everything so it never mixes with real data.
const demo = new URLSearchParams(location.search).has('demo');
const prefix = demo ? 'listen-demo-' : 'listen-';
export const audioCache = demo ? 'listen-demo-audio-v1' : 'listen-audio-v1';
export const store = {
  get(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(prefix + key));
      return value ?? fallback;
    } catch {
      return fallback;
    }
  },
  // False if it couldn't be saved, such as when storage is full.
  set(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(prefix + key);
      else localStorage.setItem(prefix + key, JSON.stringify(value));
      return true;
    } catch { return false; }
  },
};
