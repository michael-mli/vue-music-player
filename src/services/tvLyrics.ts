// Lyric videos for Cast devices with a screen: Google's own player there has no lyrics view.
// scripts/tv_lyrics.py makes them and lists them in a manifest next to them.
interface Manifest { step: number; songs: Record<string, string>; karaoke: Record<string, string> } // song id -> version

export function createTvLyrics(mediaUrl: (path: string) => string, limit = 4000) {
  let manifest: Manifest | null = null
  return {
    /** Learn which songs have one. Never fails: without the list, devices get the music alone. */
    async load() {
      try {
        const response = await fetch(mediaUrl('/tv-lyrics/manifest.json'), { cache: 'no-cache', signal: AbortSignal.timeout(limit) })
        if (response.ok) manifest = await response.json()
      } catch { /* keep what is known */ }
    },
    /** step: seconds between the places it can start from. */
    video(id: number, karaoke: boolean): { url: string; step: number } | null {
      const version = manifest?.[karaoke ? 'karaoke' : 'songs']?.[id]
      return version ? { url: mediaUrl(`/tv-lyrics/link.${id}${karaoke ? '.karaoke' : ''}.mp4?v=${version}`), step: manifest!.step } : null
    },
  }
}
