# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a modern Vue.js 3 music player application designed to replace an existing PHP-based music player while maintaining compatibility with the current file structure. It features a Spotify-inspired design, PWA capabilities, and supports existing music files and playlists.

## Git Workflow

- Work directly on `main`. Do not create feature branches, worktrees or pull requests, and do not merge branches: commit straight to `main` and push to `origin main`.
- Deploy after committing with `./deploy_all.sh`. It builds, copies `dist/` to the local web root (`/var/www/html/others/music/`), then ships it to `mc3.micsapp.com` (`deploy_remote.sh`).

## Development Commands

### Core Development
- `npm run dev` - Start development server at http://localhost:5173
- `npm run build` - Production build with type checking
- `npm run preview` - Preview production build locally
- `npm run type-check` - Run TypeScript type checking without building

### Build Variations
- `npm run build -- --mode staging` - Build for subdirectory deployment
- `npm run build -- --mode production --env-file .env.custom` - Build with custom environment

## Architecture Overview

### State Management
The application uses **Pinia** for state management with three main stores:
- `stores/player.ts` - Audio player state, playback controls, media session API
- `stores/songs.ts` - Song library, search, favorites management
- `stores/playlists.ts` - Playlist creation, editing, and management

### Component Structure
- **Player Components** (`components/Player/`) - Core audio controls, progress bar, volume
- **UI Components** (`components/UI/`) - Header, sidebar, modals, notifications
- **Lyrics Component** (`components/Lyrics/`) - Collapsible lyrics panel with search
- **Library Components** (`components/Library/`) - Song browsing and management

### File Compatibility
The app maintains compatibility with existing file structure:
- Music files: `/link.{1-N}.mp3` (where N is read from song count files)
- Lyrics files: `/lyrics/link.{number}.mp3.l`
- Playlists: `/data/{user}.{playlist}.pl`
- Song count fallback chain:
  1. `/data/song_number.txt` (primary)
  2. `/song_number.txt` (fallback)
  3. `1282` (hardcoded fallback)
- Song metadata index (artist/album/year/genre/language/duration): `/data/metadata.json` with `/metadata.json` fallback. Built offline by `scripts/build_metadata.py` (ID3 tags via mutagen + iTunes Search API), wrapped by `scripts/metadata.sh`, runnable from the Admin page (`POST /api/admin/metadata`) and automatically during `scripts/karaoke/ingest.sh`. Note: the production `data/` dir is a read-only share, so the file is written to the web root (`/var/www/html/others/music/metadata.json`).
- Correcting a song by hand: give its entry `"source": "manual"`, so a rebuild keeps it and its title replaces the one browsers remember (localStorage). The first line of its lyrics file is its title too. Raise `coverVersion` when the cover file is replaced.

### Remote Cast (admins only)
Plays on the Cast devices at home from any browser; the server is the Cast sender, so music goes on with every page closed. Ported from Mics Cinema's `remote_cast.py`.
- Server: `server/cast-protocol.js` (CASTV2 over TLS), `cast-discovery.js` (unicast mDNS, as multicast does not cross WSL's NAT), `cast-player.js` (one per device: order, repeat, karaoke, sleep timer; loads one song at a time), `cast-routes.js` (`GET /api/cast`, `GET /api/cast/:device`, `POST /api/cast/:device/:action`).
- Client: `stores/cast.ts` (devices, polling, commands through `utils/castQueue.ts`), `components/Player/CastButton.vue`. While attached, `stores/player.ts` sends its controls to `castLink` and its audio element stays silent: any new code that plays or reads `audioElement` must respect `player.casting` (use `player.playbackPosition()`).
- `.env.server`: `CAST_NETWORKS` (default `192.168.0.0/24`, empty turns casting off), `CAST_MEDIA_BASE_URL` (default `https://music.micstec.com`; the device fetches songs from here).
- Restarting `karaoke-auth` ends a cast. Journal: `pm2 logs karaoke-auth | grep '\[cast\]'`.
- Tests: `npm run test:cast`, `npm run test:cast:browser` (built app, fake devices; also covers Chrome's Cast below).

### Chrome's Own Cast (everyone, in Chrome on a computer or Android)
For devices on the network the browser is on; Google's sender SDK, no server part. Same button, store and player hooks as remote cast: `stores/cast.ts` sends device id `chrome` to `services/chromeCast.ts` instead of `castService`, and both answer with a `CastView`.
- The device holds a queue of up to 30 songs ahead (fewer with a sleep timer, so it ends about then), refilled while a page is open. It plays on with the page closed, until that queue ends.
- The device reports only the songs next to the current one, so the order is kept in localStorage `music-chrome-cast`; a reopened page picks the cast up from there. One tab at a time controls it (Web Lock of the same name).
- It never answers a request about a queue entry it does not have: every request needs a time limit.
- `VITE_CAST_MEDIA_BASE_URL`: the public site devices fetch songs from (empty = the page's own address).
- `scripts/chrome-cast-fake-sdk.mjs` copies what a real Chromecast did; change it only after trying the real thing.

### Lyrics on the TV
Google's Cast player has no lyrics view, so a Cast device **with a screen** gets a song with synced lyrics as a video (1080p: cover, lyrics moving past the line being sung, word by word where the `.lrc` has word times). Speakers, and songs without a video, get the MP3 as before. Both ways of casting do this in their `describe`.
- `scripts/tv_lyrics.py` (`npm run tv:lyrics`) makes what is missing or out of date, in `/var/www/html/others/music/tv-lyrics/`: `link.{id}.mp4`, `link.{id}.karaoke.mp4` and `manifest.json` (song id -> version, used as `?v=`). About 30 s and 40 MB a song; `--check` only counts. Recordings over 30 minutes (collections of songs) get none. It reads the lyrics with the app's own `parseLrc`.
- `ingest.sh` makes them for new songs. **After correcting a song's `.lrc`, title or cover, run it again**; after changing the picture or encoding, raise `DESIGN` in it (Cloudflare keeps the files by their `?v=`).
- It needs the Windows fonts in `/mnt/c/Windows/Fonts` (or `TV_LYRICS_FONTS`) and a Node that runs TypeScript.
- Starting inside a video, a Chromecast first plays through from the key frame before, silently and in real time (10 s with one every 10 s). So there is one every 4 s (`STEP`, `step` in the manifest), and loads and seeks go to just after one: up to 4 s earlier than asked. HLS was no faster.
- A visitor's own timing correction (localStorage) moves the lyrics on their page, not in the video. **After correcting the times in a song's `.lrc`, give the file a new `[timed:<date>]` line**: the page then drops corrections made for the old times.
- nginx (`dw-music.conf`) serves `/tv-lyrics/` with CORS, since pages on mc3 read the manifest from `VITE_CAST_MEDIA_BASE_URL`. mc3 holds no copy.
- Tests: `npm run test:tv-lyrics`, and the cast tests.

### Configuration System
Environment-based configuration in `src/config/index.ts`:
- `VITE_MUSIC_BASE_URL` - Base URL for MP3 files
- `VITE_LYRICS_BASE_URL` - Base URL for lyrics files
- `VITE_API_BASE_URL` - API endpoint base URL
- `VITE_ENABLE_MOCK_DATA` - Toggle between mock and real data

### PWA Features
Configured in `vite.config.ts` with:
- Service worker auto-registration
- Audio file caching strategy (CacheFirst, 30 days)
- API response caching (NetworkFirst, 24 hours)
- Media Session API integration for background controls

### Key Technical Details

#### Audio Management
The player store (`stores/player.ts`) handles:
- HTML5 Audio API integration
- Queue management with shuffle/repeat modes
- Media Session API for background playback controls
- Global keyboard shortcuts (Space, Ctrl+←/→, Ctrl+L)

#### Development Proxy
Vite dev server proxies:
- `/api/*` → `http://localhost:8080` (API calls)
- `/music/*` → `http://localhost:8080` (music files)
- PHP endpoints → `http://localhost:8080` (legacy compatibility)

#### TypeScript Types
Core interfaces in `src/types/index.ts`:
- `Song` - Song metadata and properties
- `Playlist` - Playlist structure
- `PlayerState` - Complete player state
- `APIResponse<T>` - Standardized API responses

### Internationalization
- Vue I18n setup in `main.ts` with English/Chinese support
- Language files in `src/locales/`
- Language switcher component with localStorage persistence

### Deployment Architecture
Supports multiple deployment scenarios:
1. Same directory as existing PHP app (recommended)
2. Subdirectory deployment with relative paths
3. Separate server/CDN deployment
4. Development setup against existing PHP server

See `DEPLOYMENT.md` for detailed deployment instructions and configurations.