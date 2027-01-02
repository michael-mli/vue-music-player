# Karaoke — Solution Design

Karaoke mode in this player is two independent features that combine into one experience:

1. **Instrumental playback** — swap the audio source to a vocals-removed version of the
   track so the user can sing over it.
2. **Synced lyrics** — show the lyrics line-by-line, highlighting the current line in time
   with playback (and letting the user click a line to seek).

The two halves are deliberately decoupled: synced lyrics improve the normal listening
experience even with vocals present, and the instrumental can play even when no synced
lyrics are found. Karaoke "mode" is just both switched on together.

---

## 1. Instrumental playback

### Where instrumentals come from

There is **no public library of instrumental versions** of arbitrary copyrighted songs —
they have to be generated. We pre-process each MP3 **offline** with
[Demucs](https://github.com/facebookresearch/demucs) (Meta's source-separation model),
keep the drums/bass/other stems, drop the vocals, and re-encode the result to MP3.

This was validated on real catalog samples before committing to the approach — see
`KARAOKE_PROGRESS.md` (Phase 0). Headline: separation works on every bitrate; quality
tracks bitrate (320k cleanest, 128k usable), and ~57% of the catalog is 128k.

### File convention

Instrumentals live **next to the originals** at the music base URL (`VITE_MUSIC_BASE_URL`,
e.g. `/data`), so the existing URL machinery (`getMusicUrl`) just works:

```
/data/link.42.mp3                 ← original (vocals + music)
/data/link.42.instrumental.mp3    ← generated instrumental
/data/karaoke_manifest.json       ← list of ids that have an instrumental
```

Because separating the whole catalog is a long offline job (and may be done incrementally
or on a GPU box), the app must know **which** songs have an instrumental. Rather than
probe with 404-prone HEAD requests, the pipeline writes a **manifest**:

```json
{ "version": 1, "generatedAt": "2026-06-29T13:00:00Z", "ids": [1, 100, 250, 1000] }
```

The app fetches this once on startup, caches it, and exposes `isAvailable(id)`.

### How the swap works (app side)

`stores/player.ts` owns a persisted `karaokeMode` boolean. Source selection is centralized
in one helper:

```
sourceUrlFor(song):
  if karaokeMode && karaokeService.isAvailable(song.id):
      return getInstrumentalUrl(song.id)   // always network — never the cached vocal blob
  return cachedBlobUrl(song.id) ?? getMusicUrl(`link.${id}.mp3`)
```

Key rules:
- **Karaoke bypasses the in-memory blob cache.** The cache holds the *vocal* version
  (preloaded for background playback); in karaoke mode we always fetch the instrumental
  over the network. The PWA background-playback guarantees only apply to the original.
- **Toggling mid-song is seamless.** `toggleKaraoke()` captures `currentTime` + play state,
  swaps `audio.src`, and on `loadedmetadata` seeks back to the saved position and resumes.
- **Availability gates the UI.** The toggle is disabled (not hidden) when the current song
  has no instrumental, with a tooltip explaining why.

### Generating the catalog (offline pipeline)

`scripts/karaoke/` contains:
- `separate.py` — runs Demucs on one or more MP3s, writes `link.{id}.instrumental.mp3`.
- `run-batch.sh` — iterates the music dir, **skips already-done** files, calls `separate.py`,
  then rebuilds `karaoke_manifest.json`.
- `build-manifest.sh` — (re)scans for `*.instrumental.mp3` and writes the manifest.
- `README.md` — setup + run instructions (CPU vs GPU, runtime expectations).

CPU separation is ~6–9 min/song; **GPU is strongly recommended** for the full ~1,339-track
catalog. The pipeline is idempotent and resumable, so it can run in chunks.

---

## 2. Synced lyrics

### Data source: LRCLIB

The existing `.l` lyrics files are **plain text with no timing**, so today's "auto-scroll"
just interpolates scroll position against playback progress (a fake). Real synced lyrics
need per-line timestamps (LRC format: `[mm:ss.xx] line text`).

We pull these from [LRCLIB](https://lrclib.net) — a free, no-auth, FOSS-friendly synced
lyrics API (~3M tracks). `services/lyricsService.ts`:
- queries LRCLIB by track title (+ duration when known) via `/api/search`,
- parses the returned `syncedLyrics` LRC into `LyricLine[] = { time, text }`,
- caches results in `localStorage` (including negative results, to avoid re-querying),
- returns `null` when nothing matches.

**Honest limitation:** LRCLIB matches on **metadata** (artist + title + duration). This
catalog has no artist field and titles are derived from the first lyric line, so match
rate will be **modest**. This is best-effort enrichment, not a guarantee.

**Same title, another song:** choosing by title and length alone gave about one older song in four
the lyrics of a different song (corrected on 2027-01-01). So both the page (`src/utils/lyricsMatch.ts`)
and `scripts/karaoke/fetch_synced_lyrics.py` now also compare the words with the song's plain `.l`
lyrics, and its length with the song's (10 s at most, as other recordings of a song are timed differently),
and take nothing rather than another song's lines. Keep the two in step;
`npm run test:lyrics` checks both on the same cases.

**No timed lyrics that fit:** a published version can have the right words and a near length and still
run seconds off. Where that was found by listening, the song's `.lrc` holds only `[lyrics:none fit]`: the page
and the KTV party show the plain lyrics, and neither the page nor `fetch_synced_lyrics.py` (even with
`--force`) looks any up. Replace the file to give the song timed lyrics after all.

**Corrected times:** a `.lrc` whose times were put right has a line `[timed:2027-01-02]` (the date; any new
text will do). A visitor's own correction of a song is kept with the timing it was made for, and dropped when
the file says it has another one.

### Rendering & fallback (`LyricsPanel.vue`)

```
if synced lyrics available and automatic lyrics selected and karaoke mode on:
    render KaraokeGuide with current phrase, previous line, and upcoming lyrics
else if synced lyrics available and automatic lyrics selected:
    render line-by-line; highlight the active line (binary-search currentTime);
    auto-center the active line; click a line → player.seek(line.time)
else:
    fall back to the existing plain-text rendering + progress-based auto-scroll
```

The active-line lookup is a binary search over the sorted `time` array on each
`currentTime` tick — cheap, no per-line watchers.

The Karaoke page also uses `KaraokeGuide` while listening to the original vocals.
The guide provides an entry countdown during the intro and explicitly timed breaks,
a line progress bar, replay with a two-second lead-in, next-line seeking, a song
timeline, and an expandable full lyric list. Its fullscreen button opens a larger
stage on supported browsers; playback controls remain available there.

Fullscreen keeps **Play**, **Pause**, **Stop**, **Next**, **Karaoke / Original**, and
a **Random / ID ↓** playback-order toggle in a fixed toolbar. **ID ↓** advances
through songs from higher to lower IDs, including after choosing a song from the
browser. Requested songs keep their FIFO priority. Selecting an order clears repeat-one
without interrupting the current song. Choosing **ID ↓** clears any previously saved
ID range so older devices do not jump back to an old maximum (for example, 1335).
A range deliberately applied afterward still works and is visible with a Clear action
in fullscreen. Repeat-all still applies.
**Search / browse** opens an independently searchable, paginated
list of ready karaoke songs, including IDs and Add to queue / Sing now actions.
Checkboxes and **Select page** support batch additions in both fullscreen and paired
search/browse lists. Selections survive filtering and pagination and enter the queue
in selection order. Closing and reopening the fullscreen browser restores its query,
page, scroll position, and selections for the current stage. Duplicates are skipped,
the 50-song limit is respected, and any
unadded selections remain selected. Paired batches wait for each host acknowledgement
and can be cancelled between requests; retries keep the same command ID.
Rainbow bars span the stage width using logarithmic bands over the musical spectrum,
with a visible baseline across the full width, including on resize and rotation. The
current lyric line stays visible above the list while searching, browsing, or scrolling.
**Full lyrics** expands an inline, scrollable dropdown below the song progress bar.
It follows the current timed line automatically, including after seeks, and collapses
when clicked again. The dropdown leaves the stage controls, queue, and pairing QR available;
lyric following scrolls its own list. The current cover is the stage
background, with a saved **Hide cover / Show cover** preference. The queue, pairing QR,
and visualization settings remain available inside fullscreen.

Enhanced LRC word timestamps (`<mm:ss.xx>` or inline `[mm:ss.xx]`) are preserved
and used for word highlighting. Standard LRC uses line progress only. Breaks
require blank timed lines or explicit vocal end markers; long intervals alone do
not imply silence. Manual lyrics remain available through the existing toggle.

Run `npm run test:lyrics` to verify parsing, countdowns, seeking, and end states.

**Timing adjustment:** Open **Adjust lyric timing** in the singing guide or regular
synced-lyrics panel. Choose the **First sung line**, then enter its actual playback
time in **Singing starts at (seconds)** (for example, `25.5`), or tap **Starts now**
when you hear that line begin. The app calculates the correction automatically.
Blank lines and common credits are skipped by default; the selector lets users
choose the right line when a source includes other introductory text. Both the
chosen line and correction are saved per song in this browser.

**Fine-tune offset** retains the **Earlier** / **Later** buttons (0.5-second steps)
and direct offset field. Positive offsets delay lyrics; negative offsets advance
them. Reset restores the source timing. Timing applies to line and word cues,
countdowns, and lyric seek/replay targets, including while paused. Both lyric views
share the settings. The audio and original LRC files are unchanged.

---

## Paired original vocal guide

In regular Karaoke (`/sing`), enable karaoke mode, select a song, and click
**Pair vocal guide**. Scan the QR code on another device, or enter the unique
six-digit code shown above it in **Pair with a karaoke player** on that device’s
Karaoke page (`/sing`) or guide page (`/sing/guide`). Then tap **Start vocal
guide**. The main player keeps playing the instrumental; the paired device
plays the original recording with vocals. Use headphones for a private guide.

The guide follows play/pause, seeking, playback rate, and song changes, including
while the host browses other pages. Each guide has its own volume and a saved
timing adjustment (positive values advance the guide for delayed outputs such
as Bluetooth). Clock estimation removes device clock differences, and ongoing
drift correction keeps the media timelines aligned. Physical speaker/headphone
latency still depends on the devices; use the timing slider to tune it by ear.

The paired device can **Play**, **Pause**, **Stop song** (pause and reset to the
beginning), **Skip song**, and seek the host. Search the host’s ready karaoke
songs by title, artist, or song ID; **Add to queue** schedules songs in request
order ahead of shuffle/repeat, and **Sing now** starts a selection immediately.
Both devices show the requested queue, and either can remove a request. Expanded
singing guides also show this live queue beside the lyrics (below them on narrow
screens). Remote play, pause, stop, seeking, skip, and Sing now keep the host in
fullscreen, including while new lyrics load or a song has only plain lyrics. Commands
are acknowledged by the host and use stable request IDs so reconnecting cannot
repeat a skip or add the same request twice.

Both fullscreen and the paired remote provide **Karaoke / Original** buttons for the
main player's audio. Switching preserves the song position and play/pause state,
keeps fullscreen and the pairing session, and synchronizes the selected mode on both
devices. The private guide always uses the original recording. Mode changes require
the host's control permission and an available instrumental; retries carry an explicit
target mode so a lost response cannot accidentally toggle back.

Back/navigation shows a warning before stopping this device’s audio. Continuing
keeps the pairing in local storage: **Return to paired karaoke** appears elsewhere
in the app, including after a reload. Returning requires a fresh audio tap. Name
your phone on the guide page to identify it in the host’s **Paired devices** list.
Both regular and fullscreen karaoke show each device’s name, verified app username,
connection state, idle time, and controls for allowing remote commands or removing it.
The username comes from the device’s authenticated app identity (including guests),
independently of its editable device name.
The host can turn controls off while keeping listening available, or remove an
individual device. Removal revokes that device and refreshes both the QR invitation
and short code; other devices retain their grants. Up to 10 devices can pair with one host.

A device expires after **30 minutes without listening or interaction**. Away,
offline, untouched paused, and guide-stopped devices time out; active listening,
controls, and searches renew activity. Background polling alone does not renew
it. The host list shows connection state and time remaining before idle removal.

Keep both pages open while listening. Guide playback requests a screen wake lock where supported
and pauses if host updates or the network connection stop. **End pairing**
or entering KTV Party invalidates the link. Switching to Original keeps pairing. Host reloads
require a fresh pairing; guide reloads preserve the pairing but require another
tap to enable audio. Sessions expire after 12 hours or two minutes without host
updates, and restarting the backend also invalidates them.

This uses the existing backend through `/api/karaoke-guide/sessions`, independently
of KTV Party features or media infrastructure. Deploy the frontend and restart the
backend together. No extra WebSocket proxy configuration is needed. Pairing tokens
live in the QR link fragment; the guide removes that fragment after opening and
exchanges the invitation for a separate device token, saved locally for returning.
Only the host token can publish playback, update the song catalog, or manage
other devices. Per-device control permissions are enforced on the backend. Live sync responses are never cached by the PWA.
Short codes are unique among active sessions, expire with the session, and exchange
directly for the same independently revocable device grant as a QR scan. Code attempts
are rate limited; joining never reveals the host token or QR invitation credential.

Run `npm run test:karaoke-guide` for route authorization, lifecycle, playback state,
device permissions/removal, idle expiry, command deduplication/deadlines, catalog
search, clock mapping, and drift correction tests. Run `node --test
scripts/player-order.test.mjs` to verify requested-song priority and stopping. After `npm run build`, run
`npm run test:karaoke-guide:browser` for isolated two-device Chrome acceptance.

## Configuration

| Key | Purpose | Default |
|-----|---------|---------|
| `VITE_MUSIC_BASE_URL` | also serves `*.instrumental.mp3` + manifest | `/data` |
| `VITE_KARAOKE_ENABLED` | master switch for the feature | `true` |
| `VITE_LRCLIB_BASE_URL` | synced-lyrics API base | `https://lrclib.net` |

If `VITE_KARAOKE_ENABLED=false`, the manifest is never fetched and the toggle is hidden —
the app behaves exactly as before.

---

## Files touched / added

**Added**
- `scripts/karaoke/{separate.py,run-batch.sh,build-manifest.sh,README.md,requirements.txt}`
- `src/services/karaokeService.ts` — manifest fetch/cache + `isAvailable(id)`
- `src/services/lyricsService.ts` — LRCLIB fetch + LRC parse + cache

**Modified**
- `src/config/index.ts` — `getInstrumentalUrl`, manifest URL, karaoke/LRCLIB config
- `src/types/index.ts` — `LyricLine`, karaoke-related types
- `src/stores/player.ts` — `karaokeMode`, `sourceUrlFor`, live swap, `toggleKaraoke`
- `src/components/Player/PlayerControls.vue` — karaoke mic toggle (desktop + mobile)
- `src/components/Lyrics/LyricsPanel.vue` — synced highlighting + click-to-seek
- `src/locales/{en,zh}.json` — karaoke strings

---

## Non-goals / future

- **Live (in-browser) vocal removal** — not feasible; separation is offline only.
- **Generating word timestamps** — the guide uses enhanced LRC when provided;
  it does not estimate syllable timings for line-only lyrics or parse YRC/QRC.
- **Scoring / pitch detection** — out of scope.
- **Caching instrumentals in the service worker** — the PWA audio cache currently targets
  originals; extending it to instrumentals is a follow-up.
