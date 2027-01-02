// Songs share titles, so timed lyrics found by title may be another song's. Their words tell.
const ENOUGH = 12 // different pairs of words or characters, to be able to tell
// The part of them they share. In this library: 0.9 and more for the same song, 0.3 to 0.6 when one is in
// simplified and the other in traditional Chinese, under 0.17 for different songs.
const SAME = 0.2

function pairs(text: string): Set<string> {
  const found = new Set<string>()
  for (const line of text.toLowerCase().replace(/\[[^\]]*\]|<[\d:.]+>/g, '').replace(/’/g, "'").split('\n')) {
    const words = line.match(/[a-z]+(?:'[a-z]+)?/g) || []
    const letters = [...line.replace(/[^\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g, '')]
    for (let i = 1; i < words.length; i++) found.add(`${words[i - 1]} ${words[i]}`)
    for (let i = 1; i < letters.length; i++) found.add(letters[i - 1] + letters[i])
  }
  return found
}

/** Right words are in time in 9 of 10 songs up to this many seconds between the lengths of the two
 * recordings, and in 6 of 10 beyond. */
export const LONGEST_GAP = 10

/** Stands in a song's .lrc when it was checked by hand that no published timed lyrics fit its recording:
 * its plain lyrics are shown, and nothing is looked up. Also in ktv-assets.js and fetch_synced_lyrics.py. */
export const NONE_FIT = '[lyrics:none fit]'

/** Whether two lyrics, timed or not, are of one song; null when there is too little text to tell. */
export function sameLyrics(one: string, other: string): boolean | null {
  const a = pairs(one), b = pairs(other), least = Math.min(a.size, b.size)
  if (least < ENOUGH) return null
  return [...a].filter(pair => b.has(pair)).length / least >= SAME
}
