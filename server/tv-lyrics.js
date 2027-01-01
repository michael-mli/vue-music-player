// Which songs have a lyric video for a Cast device with a screen. scripts/tv_lyrics.py makes them.
import fs from 'node:fs'
import path from 'node:path'

/** (song id, karaoke) => {path, step} or null. step: seconds between the places it can start from. */
export function createTvLyrics(webRoot) {
  const file = path.join(webRoot, 'tv-lyrics', 'manifest.json')
  let manifest = {}, readAt = null
  return (id, karaoke) => {
    try {
      const changedAt = fs.statSync(file).mtimeMs
      if (changedAt !== readAt) { manifest = JSON.parse(fs.readFileSync(file, 'utf8')); readAt = changedAt }
    } catch { return null }
    const version = manifest[karaoke ? 'karaoke' : 'songs']?.[id]
    return version ? { path: `/tv-lyrics/link.${id}${karaoke ? '.karaoke' : ''}.mp4?v=${version}`, step: manifest.step } : null
  }
}

/** Where to start a video instead of at time: just after a key frame, or the device takes seconds to get there. */
export function startingPoint(time, step) {
  const at = step ? Math.floor(time / step) * step : time
  return step && at ? at + 0.1 : at
}
