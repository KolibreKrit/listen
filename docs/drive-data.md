# Drive Data & Companion Extras

Listen only reads your music folders and never modifies them. Everything it writes lives in a single private folder it creates at the root of your Google Drive, named `Listen app data` by default (configurable via `appFolder` in `config.js`).

## Files written by Listen

- **`events-<device>.json`** — Append-only log of favorites and plays recorded on that device, each with a sequential `seq` number. Because each device only writes its own file, multiple devices never overwrite each other's history.
- **`log-<device>.txt`** — Diagnostic log that auto-saves while signed in. You can also copy it from Settings (**Copy log**).

## Optional `extras.json` & singer pictures

An external tool (for example, a script running on a computer that syncs with Google Drive) can place an `extras.json` file and a `pictures/` folder inside `Listen app data`. Listen reads them automatically when present.

### Example `extras.json`

```json
{
  "version": 1,
  "generated_at": "2026-12-14T12:00:00Z",
  "merged": { "<device-id>": 41 },
  "pictures": { "Aria": "aria.png" },
  "tracks": {
    "Aria - Northbound.mp3": {
      "title": "Northbound",
      "singers": ["Aria"],
      "song_title": "Northbound",
      "favorite": true,
      "plays": 12,
      "last_played": "2026-12-12T20:00:00Z",
      "status": {
        "tone": "bounce",
        "label": "Needs bounce",
        "detail": "The song changed since this MP3 was saved."
      }
    }
  }
}
```

### Field reference

- **`tracks`** — Map of track keys to optional metadata overrides and baselines. Every field inside a track entry is optional.
  - Songs directly inside the first folder configured in `config.js` are keyed by file name alone (e.g., `Aria - Northbound.mp3`).
  - Songs in subfolders or other playlists are keyed by path (e.g., `Music/Sketches/Loose Thread.mp3`).
  - Device event files (`events-<device>.json`) identify tracks using the same keys.
- **`favorite`, `plays`, `last_played`** — Baseline listening stats merged from past events.
- **`merged`** — Maps each `<device-id>` to the highest `seq` number already folded into the baseline, so Listen only replays newer events from `events-<device>.json`.
- **`status`** — Adds a badge to the track and creates a matching filter chip. Supported `tone` values:
  - `current` — filter chip only (no badge shown in the list)
  - `bounce` — amber dot
  - `unknown` — gray dot
  - `missing` — red dot
  - Optional `detail` text displays as a tooltip in the full player.
- **`pictures`** — Maps an artist/singer name to an image filename stored inside `Listen app data/pictures/`.
