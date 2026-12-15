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
// `name` identifies the song in favorites and plays: the file name in the main folder, and the
// whole path for other songs, so two files with the same name in different folders stay apart.
export function makeTrack(file, extra) {
  const parsed = parseName(file.name);
  const title = extra?.title || parsed.title;
  const singers = extra?.singers || (parsed.artist ? parsed.artist.split(/\s+&\s+/) : featured(title));
  const artist = singers.join(' & ');
  const song = extra?.song_title || null;
  const name = file.path || file.name;
  const byline = artist || parsed.recorded || file.folder || 'Unknown artist';
  return {
    id: file.id,
    name,
    title,
    artist,
    byline, // what to show under the title
    folder: file.folder || null,
    other: !!file.path,
    singers,
    people: singers.map(singerName).filter((p, i, all) => all.findIndex((x) => sameSinger(x, p)) === i),
    bytes: Number(file.size) || 0,
    modified: file.modifiedTime,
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
  ['saved', 'Recently saved'],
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

// Filter chips: All, Favorites, On this phone, then one per status label the extras file uses.
export function filters(tracks, heard, offline) {
  let favorites = 0;
  let kept = 0;
  const statuses = new Map();
  for (const t of tracks) {
    if (heard.get(t.name)?.favorite) favorites++;
    if (offline.has(t.id)) kept++;
    const st = t.status;
    if (st?.label) {
      const existing = statuses.get(st.label);
      if (existing) existing.count++;
      else statuses.set(st.label, { tone: st.tone, count: 1 });
    }
  }
  const list = [
    { key: 'all', label: 'All', count: tracks.length, test: () => true },
    { key: 'favorites', label: 'Favorites', count: favorites, test: (t) => !!heard.get(t.name)?.favorite },
    { key: 'offline', label: 'On this phone', count: kept, test: (t) => offline.has(t.id) },
  ];
  for (const [label, { tone, count }] of statuses) {
    list.push({ key: 'status:' + label, label, tone, count, test: (t) => t.status?.label === label });
  }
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
