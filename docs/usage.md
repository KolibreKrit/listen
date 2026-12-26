# Usage Guide

## Playlists & folders

- Each Google Drive folder you select becomes a playlist, including any audio files in subfolders inside it.
- Tap the playlist title at the top to switch playlists or open **Add or remove folders**.
- Folders that don't appear in the picker can be added by pasting their Google Drive folder link into the folder search box.
- If you select a subfolder that lives inside another selected folder, its songs move into their own playlist instead of appearing in both.
- Pull the list down to refresh it from Drive, or use **Reload songs** in Settings.

### File names & duplicates

- Files named `Artist - Title.mp3` split automatically into artist and title (multiple artists separated by `&` are recognized individually). When no artist is parsed from the filename or supplied by `extras.json`, featured artists in `(feat. ...)` / `[ft. ...]` are extracted from the title.
- Voice-memo style timestamps (`Title - 2_23_25, 11.52 AM.wav`) are shown as the recording date under the title.
- If a folder contains the same song stem as both a `.wav` and another audio format (such as `.mp3`), the `.wav` entry is hidden and the non-WAV file is listed.

## Browsing, search & links

- Use the header buttons to **search**, **filter** (favorites, downloaded, or custom statuses), and **sort** (newest, title, artist, most played, recently played).
- The active view—playlist, artist, filter, sort, and search query—is stored in the URL, so reloading or sharing the link opens the same view.
- Tap an artist's name in the player or choose them from a song's `⋯` menu to see all of their songs across your playlists.
- Browser back / swipe-back closes open sheets (player, Settings, folders), search, and artist views before leaving the page.

## Playback, queue & gestures

- Supports Play, Shuffle, Previous/Next, Repeat (off / all / one), seeking, and background playback with lock-screen Previous/Next controls.
- Open a song's `⋯` menu for **Play next** and **Add to queue**. Manually queued songs play ahead of the rest of the list, even if you start a different song in the meantime.
- In the full player, open the **Queue** panel to reorder upcoming tracks by dragging their handle (or using Up/Down arrow keys when focused) and remove tracks by swiping left on touch screens (or clicking `×` with a mouse).
- **Full-player gestures:** Swipe left or right on the artwork/title area to skip tracks, and pull down to dismiss the player. On wide screens, the player stays open alongside the list.

## Offline downloads

- Listen prefetches the next two tracks automatically and, unless turned off in Settings (**Download songs as they play**), saves each song locally as it plays.
- Downloaded songs play without a network connection or an active Google sign-in.
- The download button beside Shuffle downloads whatever the current list shows (a whole playlist, an artist, favorites, or search results). Tap it again while downloading to stop, or afterwards to remove those downloads (with Undo). Individual songs can be downloaded or removed from their `⋯` menu.
- **Synced playlists:** A playlist downloaded in full stays synced—new songs added to that Drive folder download automatically when the list refreshes. Any individual song you remove or cancel from a synced playlist stays excluded until you download it again.
- To clear every downloaded song, filter by **Downloaded** and remove downloads for each playlist.

## Favorites, play counts & sessions

- Favorites and play counts sync through a private folder in your Drive (see [Drive data & extras](drive-data.md)).
- A play is counted after 30 seconds or half the song's duration, whichever comes first.
- Google OAuth tokens last approximately one hour. When a token expires, downloaded songs keep playing uninterrupted; the next uncached song prompts a one-tap sign-in.
- On mobile, add the page to your Home Screen (**Share → Add to Home Screen**) to launch it like a standalone app.
