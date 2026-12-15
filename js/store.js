// localStorage that never throws (private windows, blocked storage) and stores JSON.
// The demo (?demo) keeps its own copy of everything so it never mixes with real data.
const prefix = new URLSearchParams(location.search).has('demo') ? 'listen-demo-' : 'listen-';
export const store = {
  get(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(prefix + key));
      return value ?? fallback;
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      if (value === null || value === undefined) localStorage.removeItem(prefix + key);
      else localStorage.setItem(prefix + key, JSON.stringify(value));
    } catch {}
  },
};
