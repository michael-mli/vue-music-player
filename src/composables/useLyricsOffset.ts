import { computed, ref, type Ref } from 'vue'
import { LYRICS_OFFSET_KEY, LYRICS_START_LINE_KEY, LYRICS_TIMING_KEY, normalizeLyricsOffset, parseLyricsOffsets, parseLyricsStartLines, parseLyricsTimings, type LyricsStartLine } from '@/utils/lyricsOffset'

function loadOffsets() {
  try { return parseLyricsOffsets(localStorage.getItem(LYRICS_OFFSET_KEY)) }
  catch { return {} }
}

// Shared by both lyric views. Storage is touched only at startup and on edits,
// never on playback updates; source lyric arrays remain unchanged.
const offsets = ref(loadOffsets())
const startLines = ref((() => {
  try { return parseLyricsStartLines(localStorage.getItem(LYRICS_START_LINE_KEY)) }
  catch { return {} }
})())
const saveFailed = ref(false)
// The timing each saved correction was made for, and the one each song has now.
let savedFor: Record<string, string> = (() => {
  try { return parseLyricsTimings(localStorage.getItem(LYRICS_TIMING_KEY)) }
  catch { return {} }
})()
const timings = new Map<string, string>()

function persist() {
  try {
    localStorage.setItem(LYRICS_OFFSET_KEY, JSON.stringify(offsets.value))
    localStorage.setItem(LYRICS_START_LINE_KEY, JSON.stringify(startLines.value))
    localStorage.setItem(LYRICS_TIMING_KEY, JSON.stringify(savedFor))
    saveFailed.value = false
  } catch { saveFailed.value = true }
}

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  const { [id]: _, ...rest } = record
  return rest
}

/** A correction belongs to the timing it was made for: once the song's .lrc is corrected, it is dropped. */
export function matchLyricsTiming(songId: number, timing: string) {
  const id = String(songId)
  timings.set(id, timing)
  if (!(id in offsets.value || id in startLines.value) || (savedFor[id] ?? '') === timing) return
  offsets.value = without(offsets.value, id)
  startLines.value = without(startLines.value, id)
  savedFor = without(savedFor, id)
  persist()
}

function remember(id: string) {
  const timing = timings.get(id)
  savedFor = timing ? { ...savedFor, [id]: timing } : without(savedFor, id)
}

export function useLyricsOffset(songId: Readonly<Ref<number | undefined>>) {
  const offset = computed(() => songId.value === undefined ? 0 : offsets.value[String(songId.value)] ?? 0)
  const startLine = computed(() => songId.value === undefined ? undefined : startLines.value[String(songId.value)])

  function setOffset(seconds: number, reference?: LyricsStartLine) {
    const id = songId.value
    if (id === undefined || !Number.isFinite(seconds)) return
    const next = { ...offsets.value }
    const value = normalizeLyricsOffset(seconds)
    if (value === 0) delete next[String(id)]
    else next[String(id)] = value
    offsets.value = next
    if (reference) startLines.value = { ...startLines.value, [String(id)]: { time: reference.time, text: reference.text } }
    remember(String(id))
    persist()
  }

  function setStartLine(line: LyricsStartLine) {
    if (songId.value === undefined) return
    startLines.value = { ...startLines.value, [String(songId.value)]: { time: line.time, text: line.text } }
    remember(String(songId.value))
    persist()
  }

  return { offset, setOffset, startLine, setStartLine, saveFailed }
}
