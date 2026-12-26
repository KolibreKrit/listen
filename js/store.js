// Safe storage wrapper: small boot-critical keys stay synchronous in localStorage, while larger
// or growing datasets (track lists, sync history, logs) live in IndexedDB to avoid main-thread
// JSON stalls and localStorage's ~5 MB quota cliff.
// Revision-stamped envelopes ensure newer localStorage fallbacks are never overwritten or deleted
// by stale IndexedDB entries, and degraded IDB opens are surfaced so sync never overwrites Drive.
// The demo (?demo) keeps its own copy of everything so it never mixes with real data.
const demo = new URLSearchParams(location.search).has('demo');
const prefix = demo ? 'listen-demo-' : 'listen-';
const dbName = demo ? 'listen-demo-db-v1' : 'listen-db-v1';
const KV_STORE = 'kv';
const LARGE_KEYS = ['files', 'events', 'others', 'extras', 'pictures', 'log'];

export const audioCache = demo ? 'listen-demo-audio-v1' : 'listen-audio-v1';

const largeCache = new Map(); // key → { rev, value }
let db = null;
let idbReady = false;
let idbDegraded = false; // true if IndexedDB exists but failed to open or read completely
let initPromise = null;
let revSeq = 0;

function nextRev() {
  revSeq = Math.max(revSeq + 1, Date.now());
  return revSeq;
}

function isEnvelope(v) {
  return !!v && typeof v === 'object' && typeof v.__listenRev === 'number' && 'value' in v;
}

function unwrap(raw) {
  if (isEnvelope(raw)) return { rev: raw.__listenRev, value: raw.value };
  return { rev: 0, value: raw };
}

function wrap(value, rev) {
  return { __listenRev: rev, value };
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve({ ok: false, unavailable: true, db: null });
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(KV_STORE)) req.result.createObjectStore(KV_STORE);
      };
      req.onsuccess = () => resolve({ ok: true, unavailable: false, db: req.result });
      req.onerror = () => resolve({ ok: false, unavailable: false, db: null });
      req.onblocked = () => resolve({ ok: false, unavailable: false, db: null });
    } catch {
      resolve({ ok: false, unavailable: false, db: null });
    }
  });
}

function readAllFromDb(database) {
  return new Promise((resolve) => {
    try {
      const tx = database.transaction(KV_STORE, 'readonly');
      const os = tx.objectStore(KV_STORE);
      const out = new Map();
      let failed = false;
      const req = os.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) { out.set(cur.key, cur.value); cur.continue(); }
      };
      req.onerror = () => { failed = true; };
      tx.oncomplete = () => resolve({ ok: !failed, entries: out });
      tx.onerror = () => resolve({ ok: false, entries: new Map() });
      tx.onabort = () => resolve({ ok: false, entries: new Map() });
    } catch {
      resolve({ ok: false, entries: new Map() });
    }
  });
}

function writeDb(key, envelope) {
  if (!db) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(KV_STORE, 'readwrite');
      const os = tx.objectStore(KV_STORE);
      if (envelope === null || envelope === undefined) os.delete(key);
      else os.put(envelope, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function readLocalRaw(key) {
  try {
    const raw = localStorage.getItem(prefix + key);
    if (raw === null) return { present: false, value: undefined };
    return { present: true, value: JSON.parse(raw) };
  } catch {
    return { present: false, value: undefined };
  }
}

function readLocal(key, fallback) {
  const r = readLocalRaw(key);
  if (!r.present) return fallback;
  return r.value ?? fallback;
}

function writeLocal(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(prefix + key);
    else localStorage.setItem(prefix + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export const store = {
  get(key, fallback) {
    return readLocal(key, fallback);
  },
  // False if it couldn't be saved, such as when storage is full.
  set(key, value) {
    return writeLocal(key, value);
  },
  // Hydrates large keys from IndexedDB, reconciles revision-stamped localStorage fallbacks so newer
  // fallback data always wins, and only removes localStorage copies after IDB persistence confirms.
  init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const opened = await openDb();
      if (!opened.ok) {
        idbDegraded = !opened.unavailable;
        return false;
      }
      const loaded = await readAllFromDb(opened.db);
      if (!loaded.ok) {
        try { opened.db.close(); } catch {}
        idbDegraded = true;
        return false;
      }
      db = opened.db;
      idbReady = true;
      idbDegraded = false;

      const allKeys = new Set([...LARGE_KEYS, ...loaded.entries.keys()]);
      for (const key of allKeys) {
        const hasIdb = loaded.entries.has(key);
        const idbEntry = hasIdb ? unwrap(loaded.entries.get(key)) : null;
        const localRaw = readLocalRaw(key);
        const localEntry = localRaw.present ? unwrap(localRaw.value) : null;

        if (idbEntry) revSeq = Math.max(revSeq, idbEntry.rev);
        if (localEntry) revSeq = Math.max(revSeq, localEntry.rev);

        if (localEntry && (!idbEntry || localEntry.rev > idbEntry.rev)) {
          // Newer (or unmigrated) localStorage copy wins; persist to IDB before removing localStorage.
          const rev = Math.max(localEntry.rev, nextRev());
          if (localEntry.value === null || localEntry.value === undefined) {
            largeCache.delete(key);
            if (await writeDb(key, null)) writeLocal(key, null);
          } else {
            largeCache.set(key, { rev, value: localEntry.value });
            if (await writeDb(key, wrap(localEntry.value, rev))) writeLocal(key, null);
          }
        } else if (idbEntry) {
          largeCache.set(key, idbEntry);
          if (localEntry) writeLocal(key, null); // IDB already holds an equal or newer revision
        }
      }
      return true;
    })();
    return initPromise;
  },
  getLarge(key, fallback) {
    if (largeCache.has(key)) {
      const value = largeCache.get(key).value;
      return value ?? fallback;
    }
    const localRaw = readLocalRaw(key);
    if (!localRaw.present) return fallback;
    const { value } = unwrap(localRaw.value);
    return value ?? fallback;
  },
  hasLarge(key) {
    return largeCache.has(key) || readLocalRaw(key).present;
  },
  setLarge(key, value) {
    const rev = nextRev();
    if (value === null || value === undefined) {
      largeCache.delete(key);
      if (idbReady && db) {
        writeDb(key, null).then((ok) => {
          if (ok) writeLocal(key, null);
          else writeLocal(key, wrap(null, rev));
        });
        return true;
      }
      return writeLocal(key, null);
    }
    const env = wrap(value, rev);
    largeCache.set(key, { rev, value });
    if (idbReady && db) {
      writeDb(key, env).then((ok) => {
        if (ok) {
          // Only clear any fallback if no newer write superseded this one.
          if (largeCache.get(key)?.rev === rev) writeLocal(key, null);
        } else {
          // Persist revision-stamped fallback so next startup reconciles and retains the newer value.
          writeLocal(key, env);
        }
      });
      return true;
    }
    return writeLocal(key, env);
  },
  // Awaits actual durable persistence (for migrations that delete old keys only after saving).
  async setLargeAsync(key, value) {
    const rev = nextRev();
    if (value === null || value === undefined) {
      largeCache.delete(key);
      if (idbReady && db) {
        const ok = await writeDb(key, null);
        if (ok) { writeLocal(key, null); return true; }
        return writeLocal(key, wrap(null, rev));
      }
      return writeLocal(key, null);
    }
    const env = wrap(value, rev);
    largeCache.set(key, { rev, value });
    if (idbReady && db) {
      const ok = await writeDb(key, env);
      if (ok) {
        if (largeCache.get(key)?.rev === rev) writeLocal(key, null);
        return true;
      }
      return writeLocal(key, env);
    }
    return writeLocal(key, env);
  },
  idbReady: () => idbReady,
  largeDegraded: () => idbDegraded,
};
