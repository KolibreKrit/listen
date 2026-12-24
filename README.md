# listen

A lightweight music player for MP3s in your Google Drive folders. It runs entirely in your browser:
it signs in with your Google account, plays straight from Drive, and needs no server or computer
left awake.

**Try it without an account:** [the demo](https://kolibrekrit.github.io/listen/?demo) plays a
few made-up songs and keeps nothing.

## What it does

- Each Drive folder you choose is a playlist, including the folders inside it. Lists have search,
  sorting (newest, title, singer, most and recently played) and filters (favorites, downloaded, and
  any statuses a companion tool supplies).
  The address keeps the view, so a reload or a shared link opens the same one. Pull the list down
  to reload it, or use Reload songs in Settings.
- Tap the playlist's name to switch, or to add and remove folders. A folder that isn't listed can
  be added by its Drive link. If you add a folder that's inside another one you added, its songs
  move to its own playlist. If a folder has the same song as a WAV and as a smaller file, the
  smaller one is listed.
- Play, Shuffle, Previous/Next, repeat, seeking and a queue. Songs keep playing with the
  screen locked, the next one starts by itself, and the lock screen has Previous and Next.
- **Play next** and **Add to queue** in each song's ⋯ menu. Queued songs play before the rest of the
  list, even if you start a different song meanwhile. The full player has a button that shows the
  queue, where you can drag songs into another order and swipe one left to remove it (with a mouse,
  use the X on its row).
- In the full player, swipe left or right to change song and pull down to close it. On a wide
  screen the player stays open beside the list.
- Going back closes the player, Settings, search or a singer's songs before it leaves the page.
- Tap a singer in the full player, or use the ⋯ menu, to see all their songs. Different voices of
  one singer, such as "Kasane Teto AI 2" and "Kasane Teto", count as the same singer.
- Gets the next two songs ready ahead of time and, unless you turn it off, downloads each song
  as it plays. Downloaded songs play with no connection and no sign-in. A song you removed from a
  playlist you downloaded whole stays out until you download it again.
- The button beside Shuffle downloads the songs the list shows: a playlist, a singer, your favorites
  or a search. Tap it again to stop, or afterwards to remove the downloads. One song's ⋯ menu does
  the same for that song. A playlist you download whole stays that way: songs new to its folder
  download when the list loads. To remove everything, show only Downloaded and use the button there,
  once per playlist.
- Favorites and play counts, saved to a private folder in your Drive ("Listen app data"). A play
  counts after 30 seconds or half the song, whichever comes first.
- Add it to your Home Screen (Share → Add to Home Screen) to open it like an app.

Google sign-in lasts an hour. After that the page keeps playing downloaded songs, and the next
one it needs from Drive asks you to sign in again with one tap.

## Run your own copy

The player signs in through a Google Cloud "client" that you own, so your music is only ever
read by you. Setting one up takes about 10 minutes.

1. Fork this repository and turn on GitHub Pages for it (Settings → Pages → deploy from the
   `main` branch, root folder). Your site will be at `https://<your-username>.github.io/<repo>/`.
2. Go to [console.cloud.google.com](https://console.cloud.google.com) and create a project,
   for example "Listen".
3. In **APIs & Services → Library**, enable the **Google Drive API**.
4. Open **Google Auth Platform** and choose **Get started**. Give the app a name, choose
   **External** as the audience, and enter your email where asked.
5. In **Audience → Test users**, add the Google account that holds your music. Leave the app in
   **Testing**: then only the test users you list can sign in.
6. In **Data Access → Add or remove scopes**, add:
   - `https://www.googleapis.com/auth/drive.readonly`, to read your music folders
   - `https://www.googleapis.com/auth/drive.file`, to save favorites and play counts to a file
     the player creates itself
7. In **Clients → Create client**, choose **Web application**. Under **Authorized JavaScript
   origins**, add `https://<your-username>.github.io` (exactly that: no path, no trailing slash).
   You need no redirect URIs.
8. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`) into `config.js`, set
   `folders` there to the names or links of your music folders (or remove it to be asked), and
   push. If you change `config.js` later, also raise the number in `js/version.js`: phones that
   have opened the page keep their saved copy until that number goes up.

The first time you sign in, Google warns that it hasn't verified the app. That's expected for an
app in Testing that only you use: choose **Continue**.

### Is it safe to commit the client ID?

Yes. A web client ID is public by design: every site that uses Google sign-in includes one in
its page. Google only accepts sign-ins from the origins you registered in step 7, and only from
the test users you added in step 5. There is no client secret anywhere in this setup.

## Files in your Drive

The player reads your music folders and never changes them. Everything it writes goes in one
folder it creates, "Listen app data" (rename it in `config.js` with `appFolder`):

- `events-<device>.json`: this device's favorites and plays, one numbered event each. Every device
  writes only its own file, so two phones can't overwrite each other.
- `log-<device>.txt`: a diagnostic log that saves itself while you're signed in.
  Settings can copy it too.

### Extras from a companion tool

Another program (on a computer that syncs Drive) can add an `extras.json` and a `pictures`
folder to "Listen app data". The player reads them if they're there:

```json
{
  "version": 1,
  "source": "svpstarter",
  "generated_at": "2026-12-14T12:00:00Z",
  "merged": { "<device>": 41 },
  "pictures": { "Aria": "aria.png" },
  "tracks": {
    "Aria - Northbound.mp3": {
      "title": "Northbound",
      "singers": ["Aria"],
      "song_title": "Northbound",
      "favorite": true,
      "plays": 12,
      "last_played": "2026-12-12T20:00:00Z",
      "status": { "tone": "bounce", "label": "Needs bounce", "detail": "The song changed since this MP3 was saved." }
    }
  }
}
```

- `tracks` is keyed by file name for songs directly in the first folder in `config.js`, and by path
  for all others, such as `Music/Sketches/Loose Thread.mp3`. Events name songs the same way.
  Every field is optional.
- `favorite`, `plays` and `last_played` are the baseline. `merged` says, per device, the last
  event number already folded into that baseline, so the player counts only newer events.
- `status` adds a label to the song and a filter. Its `tone` is `current` (filter only),
  `bounce`, `unknown` or `missing`.
- `pictures` maps a singer to a file in the `pictures` folder.

## Changing the code

The page is plain HTML, CSS and JavaScript modules with no build step. Open
`index.html?demo` from any local web server (`python3 -m http.server`) to try changes without
Google. Repeat visits start straight from a versioned offline copy of the page files, so slow or
flaky connections don't block opening the list. When you publish a change, raise the number in
`js/version.js`: open pages download the full new copy into a separate cache before offering a
Reload, so a release never runs mixed old and new files. If you add or rename a page file, update
the file list in `sw.js` (and the `modulepreload` links in `index.html`).
