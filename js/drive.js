// Google sign-in and every Drive call the player makes. No DOM.
import { store } from './store.js';
import { together } from './library.js';

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const SCOPES = 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file';
const SONG = 'id,name,size,modifiedTime,mimeType,parents';
const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

export class SignInNeeded extends Error {
  constructor() { super('Sign in to Google to reach Drive'); this.name = 'SignInNeeded'; }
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

  async function call(url, init = {}) {
    if (!authed()) throw new SignInNeeded();
    const response = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token.value}` } })
      .catch((error) => { throw error.name === 'AbortError' ? error : new Error('Can’t reach Google Drive'); });
    if (response.status === 401) { token = null; store.set('token', null); onAuth('expired'); throw new SignInNeeded(); }
    if (!response.ok) {
      const error = new Error(`Google Drive error ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function list(q, fields) {
    const files = [];
    let page = '';
    do {
      const r = await call(`${API}/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(`nextPageToken,files(${fields})`)}&pageSize=1000${page ? '&pageToken=' + page : ''}`);
      const body = await r.json();
      files.push(...body.files);
      page = body.nextPageToken || '';
    } while (page);
    return files;
  }

  async function about() {
    const r = await call(`${API}/about?fields=user(emailAddress,displayName)`);
    const { user } = await r.json();
    store.set('email', user.emailAddress);
    return user;
  }

  // A folder link, a folder id, or a folder name (your own folders first).
  async function findFolder(text) {
    const link = text.match(/folders\/([\w-]{10,})/) || text.trim().match(/^([\w-]{25,})$/);
    if (link) {
      const r = await call(`${API}/files/${link[1]}?fields=id,name,mimeType`);
      const f = await r.json();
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

  async function download(id, signal) {
    const r = await call(`${API}/files/${id}?alt=media`, { signal });
    return r.blob();
  }

  // The private folder for favorites, plays and logs. Only a folder this app can write to will do.
  let appFolder = store.get('appFolder', null);
  async function ensureAppFolder() {
    if (appFolder) return appFolder;
    const found = await list(`name=${quote(appFolderName)} and mimeType='${FOLDER}' and 'root' in parents and trashed=false`, 'id,name,capabilities(canAddChildren)');
    let folder = found.find((f) => f.capabilities?.canAddChildren);
    if (!folder) {
      const r = await call(`${API}/files?fields=id,name`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: appFolderName, mimeType: FOLDER, parents: ['root'] }) });
      folder = await r.json();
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
  const readJson = async (id) => (await call(`${API}/files/${id}?alt=media`)).json();

  // Writes a file in the app folder. With knownId it replaces that file; Drive's search can
  // miss a file created seconds ago, so callers remember the id instead of searching by name.
  async function writeFile(name, text, type, knownId) {
    if (knownId) {
      try {
        await call(`${UPLOAD}/files/${knownId}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': type }, body: text });
        return knownId;
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    const parent = await ensureAppFolder();
    const boundary = 'listen' + Math.random().toString(16).slice(2);
    const body = `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name, parents: [parent], mimeType: type })}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n${text}\r\n--${boundary}--`;
    const r = await call(`${UPLOAD}/files?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    return (await r.json()).id;
  }

  return {
    init, signIn, signOut, authed, about, findFolder, tree, everything, download, appFiles, children, readJson, writeFile,
    expiresAt: () => token?.expiresAt || 0,
    ready: () => !!client,
    configured: !!clientId,
  };
}
