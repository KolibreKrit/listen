// A diagnostics log that survives reloads and, while signed in, saves itself to the app folder as
// log-<device>.txt a few seconds after anything new happens.
import { store } from './store.js';

const fmt = new Intl.DateTimeFormat([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const when = (t) => fmt.format(t);

export function createLog() {
  let lines = store.get('log', []);
  let drive = null, device = '', fileId = store.get('logFile', null), timer = null, flushTimer = null, dirty = false, saving = Promise.resolve();
  const listeners = new Set();

  const text = () => lines.map((l) => `${when(l.t)} · ${l.screen} · ${l.message}`).join('\n') + '\n';

  function flush() {
    if (!dirty) return;
    dirty = false;
    clearTimeout(flushTimer);
    flushTimer = null;
    store.set('log', lines);
  }

  function save() {
    if (!drive?.authed()) return saving;
    saving = saving.catch(() => {}).then(async () => {
      fileId = await drive.writeFile(`log-${device}.txt`, text(), 'text/plain', fileId);
      store.set('logFile', fileId);
    }).catch(() => {}); // never log a failed log save: that would loop
    return saving;
  }

  function log(message) {
    lines.push({ t: Date.now(), message, screen: document.visibilityState === 'visible' ? 'screen on' : 'screen off' });
    if (lines.length > 500) lines = lines.slice(-500);
    dirty = true;
    if (!flushTimer) flushTimer = setTimeout(flush, 500);
    listeners.forEach((fn) => fn());
    clearTimeout(timer);
    timer = setTimeout(save, 5000);
  }

  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  return {
    log,
    attach(d, id) { drive = d; device = id; },
    save,
    text,
    recent: (n = 40) => lines.slice(-n).reverse().map((l) => `${when(l.t)} · ${l.screen} · ${l.message}`),
    clear() { lines = []; dirty = false; clearTimeout(flushTimer); flushTimer = null; store.set('log', lines); listeners.forEach((fn) => fn()); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
