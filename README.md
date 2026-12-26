# listen

A lightweight, client-side music player for audio files in your Google Drive folders. It signs in directly with your Google account, streams straight from Drive, caches songs offline, and needs no backend server.

**Try it without an account:** [the live demo](https://kolibrekrit.github.io/listen/?demo) plays a few generated tracks and never accesses your Google Drive.

## Highlights

- **Drive folders as playlists** — Choose one or more Google Drive folders (including subfolders), switch playlists, search, sort, and filter. Views live in the URL so reloads and shared links open in the same place.
- **Full playback & queue** — Play, shuffle, repeat, seek, lock-screen controls, swipe/pull gestures, and a reorderable queue (**Play next** / **Add to queue**). On wide screens, the player stays open beside the track list.
- **Offline playback** — Prefetches upcoming tracks, optionally caches songs as they play, and lets you download individual songs, search results, or whole playlists while signed in so downloaded songs play offline without signing in.
- **Multi-device favorites & play counts** — Syncs favorites and play history to a private folder in your Drive without modifying your music folders.
- **Installable PWA** — Add it to your phone's Home Screen to run it like a standalone app.

For detailed behavior, gestures, and filename conventions, see the [Usage Guide](docs/usage.md).

## Run your own copy

Listen connects through a Google Cloud OAuth client that you own, so only your account can access your Drive files. To self-host on GitHub Pages, fork the repo, create a Google Cloud web OAuth client, and add your Client ID to `config.js`.

Follow the full step-by-step instructions in [Setup](docs/setup.md).

## Documentation

- [Setup (Run your own copy)](docs/setup.md) — GitHub Pages hosting, Google Cloud OAuth client setup, and `config.js`
- [Usage Guide](docs/usage.md) — Playlists, filename handling, gestures, queue, offline downloads, and session behavior
- [Drive Data & Companion Extras](docs/drive-data.md) — Private app data files (`events-*.json`, `log-*.txt`) and optional `extras.json` / `pictures/` integration
- [Development](docs/development.md) — Local development (`?demo`), code layout, and versioned service worker releases
