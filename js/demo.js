// A stand-in for Google Drive (open the page with ?demo): made-up songs that are short tones,
// so anyone can try the player, and so the page can be checked without a Google account.
const names = [
  'Aria & Kestrel - Paper Lanterns.mp3', 'Aria - Northbound.mp3', 'Kestrel - Glass Harbor.mp3',
  'Mono - Small Hours.mp3', 'Aria & Mono - Second Light.mp3', 'Juniper - Weather Vane.mp3',
  'Juniper & Kestrel - Lowland.mp3', 'Mono - Static Bloom.mp3',
];
const folders = [
  { id: 'demo-songs', name: 'Demo songs' }, { id: 'demo-music', name: 'Demo music' },
  { id: 'demo-sketches', name: 'Sketches', parents: ['demo-music'] }, { id: 'demo-piano', name: 'Piano' },
];
const song = (name, parent, i, month) => ({
  name, parents: [parent], size: String(1_200_000 + i * 90_000), mimeType: 'audio/mpeg',
  modifiedTime: new Date(Date.UTC(2026, month, 14 - i, 12)).toISOString(),
});
const files = [
  ...names.map((name, i) => song(name, 'demo-songs', i, 11)),
  ...[['demo-sketches', 'Loose Thread.mp3'], ['demo-sketches', 'Tidewater - 2_23_25, 11.52 AM.wav'], ['demo-music', 'Juniper - Porch Song.mp3']].map(([parent, name], i) => song(name, parent, i, 10)),
  ...['Juniper - Slow Rain.mp3', 'Juniper - First Snow.mp3'].map((name, i) => song(name, 'demo-piano', i, 9)),
].map((f, i) => ({ id: `demo${i + 1}`, ...f }));

// A few seconds of a soft chord as a WAV file.
function tone(seed, seconds = 6) {
  const rate = 22050, n = rate * seconds, data = new DataView(new ArrayBuffer(44 + n * 2));
  const text = (at, s) => [...s].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); data.setUint32(4, 36 + n * 2, true); text(8, 'WAVEfmt ');
  data.setUint32(16, 16, true); data.setUint16(20, 1, true); data.setUint16(22, 1, true);
  data.setUint32(24, rate, true); data.setUint32(28, rate * 2, true); data.setUint16(32, 2, true); data.setUint16(34, 16, true);
  text(36, 'data'); data.setUint32(40, n * 2, true);
  const base = 220 * 2 ** ((seed % 7) / 12);
  for (let i = 0; i < n; i++) {
    const t = i / rate, fade = Math.min(1, t * 4, (seconds - t) * 4);
    const v = (Math.sin(2 * Math.PI * base * t) + 0.6 * Math.sin(2 * Math.PI * base * 1.25 * t) + 0.4 * Math.sin(2 * Math.PI * base * 1.5 * t)) / 2;
    data.setInt16(44 + i * 2, v * fade * 9000, true);
  }
  return new Blob([data], { type: 'audio/wav' });
}

const extras = {
  version: 1,
  generated_at: '2026-12-14T12:00:00Z',
  merged: {},
  tracks: {
    [names[0]]: { favorite: true, plays: 4, last_played: '2026-12-13T20:00:00Z', song_title: 'Paper Lanterns' },
    [names[1]]: { plays: 2, last_played: '2026-12-12T20:00:00Z', status: { tone: 'bounce', label: 'Needs bounce', detail: 'The song changed since this MP3 was saved.' } },
    [names[3]]: { status: { tone: 'unknown', label: 'Earlier version', detail: 'An older MP3 of Small Hours.' } },
  },
};

export function createDemoDrive() {
  const written = new Map();
  let signedIn = true;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    configured: true,
    init: () => true,
    ready: () => true,
    authed: () => signedIn,
    expiresAt: () => Date.now() + 3600_000,
    signIn: async () => { signedIn = true; },
    signOut: () => { signedIn = false; },
    about: async () => ({ emailAddress: 'demo@example.com', displayName: 'Demo' }),
    findFolder: async (text) => {
      const folder = folders.find((f) => f.name === text.trim());
      if (!folder) throw new Error(`No folder called “${text.trim()}” in this Google account`);
      return { id: folder.id, name: folder.name };
    },
    tree: async (tops, skip = new Set()) => {
      await wait(200);
      const found = [...tops];
      for (const top of found) if (tops.includes(top) || !skip.has(top.id)) found.push(...folders.filter((f) => f.parents?.includes(top.id)));
      return { folders: found, files: files.filter((f) => found.some((x) => f.parents.includes(x.id) && (tops.includes(x) || !skip.has(x.id)))) };
    },
    everything: async () => { await wait(400); return { folders, files }; },
    download: async (id, signal) => {
      await new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
        const t = setTimeout(resolve, 300);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
      });
      return tone(Number(id.replace(/\D/g, '')) || 1);
    },
    appFiles: async () => [{ id: 'extras', name: 'extras.json', modifiedTime: extras.generated_at, mimeType: 'application/json' },
      ...[...written.keys()].map((name) => ({ id: name, name, modifiedTime: new Date().toISOString(), mimeType: 'application/json' }))],
    children: async () => [],
    readJson: async (id) => (id === 'extras' ? extras : JSON.parse(written.get(id) || 'null')),
    writeFile: async (name, text) => { written.set(name, text); return name; },
  };
}
