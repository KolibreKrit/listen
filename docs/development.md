# Development

Listen is plain HTML, CSS, and ES modules with no build step or bundler.

## Running locally

Serve the repository root with any static HTTP server:

```sh
python3 -m http.server
```

Then open `http://localhost:8000/?demo` to test changes using built-in synthetic audio and mock folders—no Google account required. Demo data is stored under separate `localStorage` (`listen-demo-*`), IndexedDB (`listen-demo-db-v1`), and Cache Storage (`listen-demo-audio-v1`) namespaces so it never mixes with real data.

## Code layout

| Path | Responsibility |
| --- | --- |
| `index.html`, `style.css` | App shell markup, responsive layout (mobile sheets + wide-screen split view), light/dark themes |
| `config.js` | Deployment-specific Google OAuth client ID, default folders, and app data folder name |
| `sw.js` | Atomic, versioned offline cache for app shell files (audio/pictures are managed separately in `js/offline.js`) |
| `js/app.js` | UI rendering, row pool, sheets/menus, URL/history state, download manager, lifecycle |
| `js/library.js` | Pure functions for filename parsing, playlist arrangement, search, sorting, filters, and event folding |
| `js/drive.js` | Google Identity Services OAuth token client and Drive v3 API calls |
| `js/sync.js` | Multi-device favorites/plays event sync and `extras.json` loading |
| `js/player.js`, `js/queue.js` | Audio playback, prefetching, Media Session lock-screen integration, and queue ordering |
| `js/offline.js`, `js/store.js` | Cache Storage persistence for songs/pictures and storage wrapper (IndexedDB `listen-db-v1` for large datasets with `localStorage` fallback for small keys and restricted environments) |
| `js/gestures.js`, `js/motion.js` | Touch swipes, pull-to-refresh, drag-to-reorder, and Web Animations API transitions |
| `js/demo.js` | Mock Drive implementation with generated WAV chords for `?demo` |
| `js/log.js`, `js/icons.js`, `js/version.js` | Diagnostics log, inline SVG icons, and release version number |

## Publishing releases

Repeat visits boot directly from a versioned offline cache of the app shell so slow or flaky connections never block opening the player.

When publishing a change:

1. **Bump `VERSION` in `js/version.js`.** Open tabs detect the higher number, download the complete new file set into a fresh `listen-shell-v<N>` cache via the service worker, and offer a **Reload** banner—ensuring a release never runs a mix of old and new files.
2. **If you add, remove, or rename a file**, update:
   - the `FILES` list in `sw.js`
   - the `<link rel="modulepreload">` entries in `index.html` (for JS modules)
