// Pure functions over the song list and listening history. No DOM, no network.

// "Singer & Singer - Title.mp3" → { artist, title }. A file without " - " is all title.
export function parseName(name) {
  const base = name.replace(/\.[^./]+$/, '');
  const at = base.indexOf(' - ');
  return at > 0 ? { artist: base.slice(0, at).trim(), title: base.slice(at + 3).trim() } : { artist: '', title: base.trim() };
}

// One song as the page shows it. `extra` is the optional per-file entry of the extras file.
export function makeTrack(file, extra) {
  const parsed = parseName(file.name);
  return {
    id: file.id,
    name: file.name,
    title: extra?.title || parsed.title,
    artist: extra?.singers?.join(' & ') || parsed.artist,
    singers: extra?.singers || (parsed.artist ? parsed.artist.split(/\s+&\s+/) : []),
    bytes: Number(file.size) || 0,
    modified: file.modifiedTime,
    song: extra?.song_title || null,
    status: extra?.status || null,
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

const fold = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function search(tracks, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return tracks;
  return tracks.filter((t) => {
    const hay = fold([t.title, t.artist, t.song || '', t.name].join(' '));
    return words.every((w) => hay.includes(w));
  });
}

export const SORTS = [
  ['saved', 'Recently saved'],
  ['title', 'Title'],
  ['singers', 'Singer'],
  ['plays', 'Most played'],
  ['played', 'Recently played'],
];

export function sort(tracks, how, heard) {
  const h = (t) => heard.get(t.name) || { plays: 0, lastPlayed: null };
  const byTitle = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
  const rules = {
    saved: (a, b) => (b.modified || '').localeCompare(a.modified || '') || byTitle(a, b),
    title: (a, b) => byTitle(a, b) || a.artist.localeCompare(b.artist),
    singers: (a, b) => a.artist.localeCompare(b.artist, undefined, { sensitivity: 'base' }) || byTitle(a, b),
    plays: (a, b) => h(b).plays - h(a).plays || (h(b).lastPlayed || '').localeCompare(h(a).lastPlayed || '') || byTitle(a, b),
    played: (a, b) => (h(b).lastPlayed || '').localeCompare(h(a).lastPlayed || '') || byTitle(a, b),
  };
  return [...tracks].sort(rules[how] || rules.saved);
}

// Filter chips: All, Favorites, On this phone, then one per status label the extras file uses.
export function filters(tracks, heard, offline) {
  const list = [
    { key: 'all', label: 'All', test: () => true },
    { key: 'favorites', label: 'Favorites', test: (t) => !!heard.get(t.name)?.favorite },
    { key: 'offline', label: 'On this phone', test: (t) => offline.has(t.id) },
  ];
  const labels = new Map();
  for (const t of tracks) if (t.status?.label && !labels.has(t.status.label)) labels.set(t.status.label, t.status.tone);
  for (const [label, tone] of labels) list.push({ key: 'status:' + label, label, tone, test: (t) => t.status?.label === label });
  return list.map((f) => ({ ...f, count: tracks.filter(f.test).length }));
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
