// A diagnostics log that survives reloads and, while signed in, saves itself to the app folder as
// log-<device>.txt a few seconds after anything new happens.
import { store } from './store.js';

const when = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function createLog() {
  let lines = store.get('log', []);
  let drive = null, device = '', fileId = store.get('logFile', null), timer = null, saving = Promise.resolve();
  const listeners = new Set();

  const text = () => lines.map((l) => `${when(l.t)} · ${l.screen} · ${l.message}`).join('\n') + '\n';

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
    lines = lines.slice(-500);
    store.set('log', lines);
    listeners.forEach((fn) => fn());
    clearTimeout(timer);
    timer = setTimeout(save, 5000);
  }

  return {
    log,
    attach(d, id) { drive = d; device = id; },
    save,
    text,
    recent: (n = 40) => lines.slice(-n).reverse().map((l) => `${when(l.t)} · ${l.screen} · ${l.message}`),
    clear() { lines = []; store.set('log', lines); listeners.forEach((fn) => fn()); },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
