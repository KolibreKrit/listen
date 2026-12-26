// Google sign-in and every Drive call the player makes. No DOM.
import { store } from './store.js';
import { together } from './library.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const SCOPES = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';
const SONG = 'id,name,size,modifiedTime,mimeType,parents';
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const METADATA_TIMEOUT = 30_000;
const STREAM_IDLE_TIMEOUT = 30_000;
const KEEPALIVE_BYTE_LIMIT = 60_000;
const encoder = new TextEncoder();
const utf8Bytes = (text) => encoder.encode(text).byteLength;
const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export class SignInNeeded extends Error {
  constructor() { super('Sign in to Google to reach Drive'); this.name = 'SignInNeeded'; }
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
  });
}

// Wraps a Response's ReadableStream with a resettable inactivity timeout so stalled transfers fail
// cleanly instead of hanging a download worker or player forever.
function withIdleTimeout(response, controller, idleMs) {
  if (!response.body || !(idleMs > 0)) return response;
  const reader = response.body.getReader();
  let timer = null;
  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      reader.cancel().catch(() => {});
      controller.abort();
    }, idleMs);
  };
  const clear = () => { clearTimeout(timer); timer = null; };
  reset();
  const body = new ReadableStream({
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clear();
          streamController.close();
          return;
        }
        reset();
        streamController.enqueue(value);
      } catch (error) {
        clear();
        streamController.error(error);
      }
    },
    cancel(reason) {
      clear();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createDrive({ clientId, appFolderName, onAuth = () => {} }) {
  let token = store.get('token', null);
  let client = null;
  let waiting = null; // { resolve, reject } for the sign-in in progress

  const authed = () => !!token && Date.now() < token.expiresAt - 60000;

  function init() {
    if (client || !clientId || !window.google?.accounts?.oauth2) return !!client;
    client = google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      callback: (response) => {
        const pending = waiting; waiting = null;
        if (response.error) { pending?.reject(new Error(response.error_description || response.error)); return; }
        token = { value: response.access_token, expiresAt: Date.now() + Number(response.expires_in) * 1000 };
        store.set('token', token);
        onAuth('signed-in');
        pending?.resolve();
        if (!store.get('email', null)) about().catch(() => {});
      },
      error_callback: (error) => {
        const pending = waiting; waiting = null;
        const problem = new Error(error.type === 'popup_failed_to_open' ? 'The browser blocked the Google sign-in window' : 'Google sign-in didn’t finish');
        problem.closed = error.type === 'popup_closed'; // the listener closed it, so there's nothing to tell them
        pending?.reject(problem);
      },
    });
    onAuth('ready');
    return true;
  }

  // Must run inside a tap: iOS only opens Google's window from a user gesture.
  function signIn() {
    if (!init()) return Promise.reject(new Error('Google sign-in has not loaded yet'));
    if (waiting) return waiting.promise;
    const entry = {};
    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
    waiting = entry;
    const hint = store.get('email', null);
    client.requestAccessToken({ prompt: '', ...(hint ? { login_hint: hint } : {}) });
    return entry.promise;
  }

  function signOut() {
    if (token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token.value, () => {});
    token = null;
    store.set('token', null);
    onAuth('signed-out');
  }

  // Runs a Drive request with bounded exponential-backoff retries on transient errors.
  // When `consume` is provided, the deadline remains active through response body consumption.
  async function call(url, init = {}, { retries = 2, timeout = METADATA_TIMEOUT, idleTimeout = 0, consume = null } = {}) {
    const method = (init.method || 'GET').toUpperCase();
    const maxAttempts = method === 'GET' ? retries + 1 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (!authed()) throw new SignInNeeded();
      const controller = (timeout > 0 || idleTimeout > 0) ? new AbortController() : null;
      let timedOut = false;
      const onOuterAbort = () => controller?.abort();
      if (controller && init.signal) {
        if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        init.signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const timer = controller && timeout > 0 ? setTimeout(() => { timedOut = true; controller.abort(); }, timeout) : null;
      const detachOuter = () => {
        if (controller && init.signal) init.signal.removeEventListener('abort', onOuterAbort);
      };
      let response;
      try {
        response = await fetch(url, {
          ...init,
          signal: controller ? controller.signal : init.signal,
          headers: { ...(init.headers || {}), Authorization: `Bearer ${token.value}` },
        });
      } catch (error) {
        clearTimeout(timer);
        detachOuter();
        if (error.name === 'AbortError' && !timedOut) throw error;
        if (attempt + 1 < maxAttempts) {
          await wait(500 * 2 ** attempt, init.signal);
          continue;
        }
        throw new Error(timedOut ? 'Google Drive took too long to respond' : 'Can’t reach Google Drive');
      }

      if (response.status === 401) {
        clearTimeout(timer);
        detachOuter();
        response.body?.cancel?.().catch(() => {});
        token = null; store.set('token', null); onAuth('expired');
        throw new SignInNeeded();
      }
      if (RETRYABLE.has(response.status) && attempt + 1 < maxAttempts) {
        clearTimeout(timer);
        detachOuter();
        response.body?.cancel?.().catch(() => {});
        const retryAfter = Number(response.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 500 * 2 ** attempt;
        await wait(delay, init.signal);
        continue;
      }
      if (!response.ok) {
        clearTimeout(timer);
        detachOuter();
        response.body?.cancel?.().catch(() => {});
        const error = new Error(`Google Drive error ${response.status}`);
        error.status = response.status;
        throw error;
      }

      if (consume) {
        try {
          const result = await consume(response);
          clearTimeout(timer);
          detachOuter();
          return result;
        } catch (error) {
          clearTimeout(timer);
          detachOuter();
          response.body?.cancel?.().catch(() => {});
          if (error.name === 'AbortError' && !timedOut) throw error;
          if (attempt + 1 < maxAttempts) {
            await wait(500 * 2 ** attempt, init.signal);
            continue;
          }
          throw new Error(timedOut ? 'Google Drive took too long to respond' : 'Can’t reach Google Drive');
        }
      }

      clearTimeout(timer);
      if (idleTimeout > 0 && controller) {
        const wrapped = withIdleTimeout(response, controller, idleTimeout);
        return wrapped;
      }
      detachOuter();
      return response;
    }
  }

  const callJson = (url, init = {}, opts = {}) => call(url, init, { ...opts, consume: (r) => r.json() });

  async function list(q, fields) {
    const files = [];
    let page = '';
    do {
      const body = await callJson(`${API}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}&pageSize=1000${page ? '&pageToken=' + page : ''}`);
      files.push(...body.files);
      page = body.nextPageToken || '';
    } while (page);
    return files;
  }

  async function about() {
    const { user } = await callJson(`${API}/about?fields=user(emailAddress,displayName)`);
    store.set('email', user.emailAddress);
    return user;
  }

  // A folder link, a folder id, or a folder name (your own folders first).
  async function findFolder(text) {
    const link = text.match(/folders\/([\w-]{10,})/) || text.trim().match(/^([\w-]{25,})$/);
    if (link) {
      const f = await callJson(`${API}/files/${link[1]}?fields=id,name,mimeType`);
      if (f.mimeType !== FOLDER) throw new Error('That link is not a folder');
      return { id: f.id, name: f.name };
    }
    const found = await list(`name=${quote(text.trim())} and mimeType='${FOLDER}' and trashed=false`, 'id,name,owners(me)');
    const folder = found.find((f) => f.owners?.some((o) => o.me)) || found[0];
    if (!folder) throw Object.assign(new Error(`No folder called “${text.trim()}” in this Google account`), { status: 404 });
    return { id: folder.id, name: folder.name };
  }

  // Folders and songs inside `tops`, however deep, without opening the folders in `skip`. Asks once
  // per level of folders.
  async function tree(tops, skip = new Set()) {
    const found = { folders: [...tops], files: [] };
    const seen = new Set(tops.map((f) => f.id));
    let level = [...seen];
    while (level.length) {
      const groups = [];
      for (let i = 0; i < level.length; i += 40) groups.push(level.slice(i, i + 40));
      const items = (await Promise.all(groups.map((ids) =>
        list(`(${ids.map((id) => `${quote(id)} in parents`).join(' or ')}) and (mimeType='${FOLDER}' or mimeType contains 'audio/') and trashed=false`, SONG)))).flat();
      level = [];
      for (const f of items) {
        if (f.mimeType !== FOLDER) { found.files.push(f); continue; }
        if (seen.has(f.id)) continue;
        seen.add(f.id);
        found.folders.push({ id: f.id, name: f.name, parents: f.parents });
        if (!skip.has(f.id)) level.push(f.id);
      }
    }
    return found;
  }

  // Every folder and song in Drive. Folders other people share are opened one level at a time,
  // because a search can leave out what's inside them.
  async function everything() {
    const [folders, files] = await Promise.all([
      list(`mimeType='${FOLDER}' and trashed=false`, 'id,name,parents,ownedByMe'),
      list("mimeType contains 'audio/' and trashed=false", SONG),
    ]);
    const shared = folders.filter((f) => f.ownedByMe === false);
    return together({ folders: [], files }, await tree(shared), { folders, files: [] });
  }

  // Streams a file response with a resettable inactivity timeout so stalled transfers don't hang.
  async function stream(id, signal) {
    return call(`${API}/files/${id}?alt=media`, { signal }, { retries: 1, timeout: METADATA_TIMEOUT, idleTimeout: STREAM_IDLE_TIMEOUT });
  }

  async function download(id, signal) {
    const r = await stream(id, signal);
    return r.blob();
  }

  // The private folder for favorites, plays and logs. Only a folder this app can write to will do.
  let appFolder = store.get('appFolder', null);
  async function ensureAppFolder() {
    if (appFolder) return appFolder;
    const found = await list(`name=${quote(appFolderName)} and mimeType='${FOLDER}' and 'root' in parents and trashed=false`, 'id,name,capabilities(canAddChildren)');
    let folder = found.find((f) => f.capabilities?.canAddChildren);
    if (!folder) {
      folder = await callJson(`${API}/files?fields=id,name`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: appFolderName, mimeType: FOLDER, parents: ['root'] }),
      });
    }
    appFolder = folder.id;
    store.set('appFolder', appFolder);
    return appFolder;
  }

  async function appFiles() {
    const id = await ensureAppFolder();
    try {
      return await list(`${quote(id)} in parents and trashed=false`, 'id,name,modifiedTime,mimeType');
    } catch (error) {
      if (error.status === 404) { appFolder = null; store.set('appFolder', null); return appFiles(); }
      throw error;
    }
  }

  const children = (folderId) => list(`${quote(folderId)} in parents and trashed=false`, 'id,name,modifiedTime');
  const readJson = (id) => callJson(`${API}/files/${id}?alt=media`);

  // Writes a file in the app folder. With knownId it replaces that file; Drive's search can
  // miss a file created seconds ago, so callers remember the id instead of searching by name.
  async function writeFile(name, text, type, knownId, { keepalive = false } = {}) {
    // Fetch keepalive enforces a 64 KiB limit in UTF-8 bytes, not UTF-16 code units.
    if (knownId) {
      const ka = keepalive && utf8Bytes(text) <= KEEPALIVE_BYTE_LIMIT;
      try {
        await call(`${UPLOAD}/files/${knownId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': type }, body: text, keepalive: ka });
        return knownId;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    const parent = await ensureAppFolder();
    const boundary = 'listen' + Math.random().toString(16).slice(2);
    const body = `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name, parents: [parent], mimeType: type })}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n${text}\r\n--${boundary}--`;
    const ka = keepalive && utf8Bytes(body) <= KEEPALIVE_BYTE_LIMIT;
    const created = await callJson(`${UPLOAD}/files?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
      keepalive: ka,
    });
    return created.id;
  }

  return {
    init, signIn, signOut, authed, about, findFolder, tree, everything, stream, download, appFiles, children, readJson, writeFile,
    expiresAt: () => token?.expiresAt || 0,
    ready: () => !!client,
    configured: !!clientId,
  };
}
