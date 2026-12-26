// Pure functions over the song list and listening history. No DOM, no network.

const fold = (s) => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const baseCompare = new Intl.Collator(undefined, { sensitivity: 'base' }).compare;
const exactCompare = new Intl.Collator().compare;
const isoDesc = (a, b) => (b < a ? -1 : b > a ? 1 : 0);
const EMPTY_HEARD = Object.freeze({ plays: 0, lastPlayed: '' });

// A recording app's date at the end of a name, such as "2_23_25, 11.52 AM".
const STAMP = /^(\d{1,2})_(\d{1,2})_(\d{2,4}), (\d{1,2})\.(\d{2})\s*([AP]M)$/i;

// "Singer & Singer - Title.mp3" → { artist, title }. A file without " - " is all title, and
// "Title - 2_23_25, 11.52 AM.wav" is a title and when it was recorded.
export function parseName(name) {
  const base = name.replace(/\.[^./]+$/, '');
  const at = base.indexOf(' - ');
  const stamp = at > 0 && STAMP.exec(base.slice(at + 3).trim());
  if (stamp) return { artist: '', title: base.slice(0, at).trim(), recorded: `${stamp[1]}/${stamp[2]}/${stamp[3]}, ${stamp[4]}:${stamp[5]} ${stamp[6].toUpperCase()}` };
  return at > 0 ? { artist: base.slice(0, at).trim(), title: base.slice(at + 3).trim() } : { artist: '', title: base.trim() };
}

// The same song saved as both a WAV and something smaller in one folder is one song: keep the
// smaller file, which starts sooner and takes less of the phone.
export function withoutSpareWavs(files) {
  const isWav = (f) => /\.wav$/i.test(f.name);
  const stem = (f) => (f.path || f.name).replace(/\.[^./]+$/, '');
  const smaller = new Set(files.filter((f) => !isWav(f)).map(stem));
  return files.filter((f) => !isWav(f) || !smaller.has(stem(f)));
}

// ---------- Folders ----------
// `found` is what Drive has: { folders: [{ id, name, parents }], files }.
export function together(...parts) {
  const unique = (key) => {
    const byId = new Map();
    for (const part of parts) for (const x of part[key]) byId.set(x.id, { ...byId.get(x.id), ...x });
    return [...byId.values()];
  };
  return { folders: unique('folders'), files: unique('files') };
}

// Puts each song in its playlist. A playlist is a chosen folder and everything inside it, except
// what's in another chosen folder. Favorites and plays know a song by its path, or by its file name
// right inside the `home` folder. `paths` keeps the path each folder was first chosen with, so a
// song's path doesn't depend on what else is chosen.
export function arrange({ folders, files }, lists, { home, paths }) {
  const known = new Map([...lists, ...folders].map((f) => [f.id, f]));
  const chosen = new Set(lists.map((l) => l.id));
  const above = (f) => known.get(f.parents?.find((id) => known.has(id)));
  const listOf = (f) => (!f || chosen.has(f.id) ? f?.id : listOf(above(f)));
  const pathOf = (f) => paths[f.id] || (above(f) ? `${pathOf(above(f))}/` : '') + f.name;
  const songs = [];
  for (const { parents, ...f } of files) {
    const folder = above({ parents }), list = listOf(folder);
    if (list) songs.push({ ...f, list, folder: folder.name, path: folder.id === home ? undefined : `${pathOf(folder)}/${f.name}` });
  }
  return { files: withoutSpareWavs(songs), paths: { ...paths, ...Object.fromEntries(lists.map((l) => [l.id, pathOf(known.get(l.id))])) } };
}

// The folders to choose from, most songs first: those with songs right inside them, and those that
// bring several such folders together, and the one `asked` for by link. Songs in a chosen folder don't
// count for the one around it.
export function folderChoices({ folders, files }, chosen, asked) {
  const known = new Map(folders.map((f) => [f.id, { ...f, own: [], inside: [] }]));
  const above = (f) => known.get(f.parents?.find((id) => known.has(id)));
  for (const f of files) above(f)?.own.push(f);
  for (const f of known.values()) { f.own = withoutSpareWavs(f.own).length; above(f)?.inside.push(f); }
  const count = (f, skip) => f.inside.filter((x) => !skip.has(x.id)).map((x) => count(x, skip))
    .reduce((sum, x) => ({ songs: sum.songs + x.songs, places: sum.places + x.places }), { songs: f.own, places: f.own ? 1 : 0 });
  const nothing = new Set();
  return [...known.values()].map((f) => {
    const all = count(f, nothing).songs, { songs, places } = count(f, chosen), parent = above(f);
    const several = f.inside.filter((x) => count(x, nothing).songs).length > 1;
    if (!chosen.has(f.id) && !f.own && !several && !(f.id === asked && all)) return null;
    const where = f.inside.length && places && !(places === 1 && f.own) ? ` in ${places} folder${places === 1 ? '' : 's'}`
      : parent ? ` in ${parent.name}` : f.ownedByMe === false ? ', shared with you' : '';
    const about = songs ? `${songs} song${songs === 1 ? '' : 's'}${where}` : all ? 'No other songs' : 'No songs';
    return { id: f.id, name: f.name, all, about, searchText: fold(f.name) };
  }).filter(Boolean).sort((a, b) => b.all - a.all || baseCompare(a.name, b.name));
}

// The person behind a voice's name, so one singer's voices and versions count as one singer:
// "Kasane Teto AI 2" → "Kasane Teto", "HATSUNE_MIKU_V6_SOFT" → "Hatsune Miku".
export function singerName(voice) {
  const base = voice.replace(/_V\d+[A-Z]*(_.*)?$/i, '').replace(/\s+AI(\s+\d+)?$/i, '').trim() || voice;
  if (!base.includes('_')) return base;
  const words = base.split('_').filter(Boolean);
  return (base === base.toUpperCase() ? words.map((w) => w[0] + w.slice(1).toLowerCase()) : words).join(' ');
}
export const sameSinger = (a, b) => fold(a) === fold(b);
const featured = (title) => /[([](?:feat|ft)\.?\s+([^)\]]+)[)\]]/i.exec(title)?.[1].split(/\s*(?:&|,)\s*/).filter(Boolean) || [];

// One song as the page shows it. `extra` is the optional per-file entry of the extras file.
// `name` identifies the song in favorites and plays; see `arrange`.
export function makeTrack(file, extra) {
  const parsed = parseName(file.name);
  const title = extra?.title || parsed.title;
  const singers = extra?.singers || (parsed.artist ? parsed.artist.split(/\s+&\s+/) : featured(title));
  const artist = singers.join(' & ');
  const song = extra?.song_title || null;
  const name = file.path || file.name;
  const byline = artist || parsed.recorded || file.folder;
  return {
    id: file.id,
    name,
    title,
    artist,
    byline, // what to show under the title
    list: file.list, // the id of the folder whose playlist it's in
    singers,
    people: singers.map(singerName).filter((p, i, all) => all.findIndex((x) => sameSinger(x, p)) === i),
    bytes: Number(file.size) || 0,
    modified: file.modifiedTime,
    mimeType: file.mimeType || '',
    song,
    status: extra?.status || null,
    searchText: fold(`${title} ${byline} ${song || ''} ${name}`),
  };
}

// Favorites and plays, folded from the extras file's baseline and every device's events.
// A device's events up to extras.merged[device] are already counted in the baseline.
export function listening(extras, deviceFiles) {
  const state = new Map();
  const entry = (name) => {
    if (!state.has(name)) state.set(name, { favorite: false, plays: 0, lastPlayed: null });
    return state.get(name);
  };
  for (const [name, t] of Object.entries(extras?.tracks || {})) {
    const s = entry(name);
    s.favorite = !!t.favorite;
    s.plays = t.plays || 0;
    s.lastPlayed = t.last_played || null;
  }
  const merged = extras?.merged || {};
  const events = deviceFiles.flatMap((file) =>
    (file?.events || []).filter((e) => !(merged[file.device] >= e.seq)));
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  for (const e of events) {
    const s = entry(e.track);
    if (e.type === 'favorite') s.favorite = !!e.value;
    if (e.type === 'play') {
      s.plays += 1;
      if (!s.lastPlayed || e.at > s.lastPlayed) s.lastPlayed = e.at;
    }
  }
  return state;
}

export function search(tracks, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return tracks;
  return tracks.filter((t) => {
    const hay = t.searchText ?? fold(`${t.title} ${t.artist} ${t.song || ''} ${t.name}`);
    return words.every((w) => hay.includes(w));
  });
}

export const SORTS = [
  ['saved', 'Newest'],
  ['title', 'Title'],
  ['singers', 'Singer'],
  ['plays', 'Most played'],
  ['played', 'Recently played'],
];

export function sort(tracks, how, heard) {
  const h = (t) => heard.get(t.name) || EMPTY_HEARD;
  const byTitle = (a, b) => baseCompare(a.title, b.title);
  const rules = {
    saved: (a, b) => isoDesc(a.modified || '', b.modified || '') || byTitle(a, b),
    title: (a, b) => byTitle(a, b) || exactCompare(a.byline, b.byline),
    singers: (a, b) => baseCompare(a.byline, b.byline) || byTitle(a, b),
    plays: (a, b) => h(b).plays - h(a).plays || isoDesc(h(a).lastPlayed || '', h(b).lastPlayed || '') || byTitle(a, b),
    played: (a, b) => isoDesc(h(a).lastPlayed || '', h(b).lastPlayed || '') || byTitle(a, b),
  };
  return [...tracks].sort(rules[how] || rules.saved);
}

// Filters: All, Favorites, Downloaded, then one per status label the extras file uses.
export function filters(tracks, heard, offline) {
  const list = [
    { key: 'all', label: 'All', test: () => true },
    { key: 'favorites', label: 'Favorites', none: 'No favorites', test: (t) => !!heard.get(t.name)?.favorite },
    { key: 'downloaded', label: 'Downloaded', none: 'No downloaded songs', test: (t) => offline.has(t.id) },
  ];
  const statuses = new Map(tracks.filter((t) => t.status?.label).map((t) => [t.status.label, t.status.tone]));
  for (const [label, tone] of statuses) list.push({ key: 'status:' + label, label, tone, test: (t) => t.status?.label === label });
  return list;
}

// A play counts once the listener has heard half the song or 30 seconds, whichever is less.
export const playThreshold = (duration) =>
  Number.isFinite(duration) && duration > 0 ? Math.min(30, duration / 2) : 30;

export function shuffled(items, first) {
  const rest = items.filter((x) => x !== first);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return first === undefined ? rest : [first, ...rest];
}

export const megabytes = (n) => (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + ' MB';
export const clock = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '–:––';
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
