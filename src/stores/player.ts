import { defineStore } from 'pinia'
import { ref, computed, shallowRef } from 'vue'
import type { Song, PlayerState, PlayMode, CastLink, CastOrder, CastView } from '@/types'
import { getMusicUrl, getPosterUrl, getInstrumentalUrl } from '@/config'
import { songService } from '@/services/songService'
import { audioCacheService } from '@/services/audioCacheService'
import { karaokeService } from '@/services/karaokeService'
import { debugLogger, isDebugMode } from '@/services/debugLogger'
import { MIC_CAPTURE_STATE_EVENT } from '@/composables/useMicDevices'
import type { MicCaptureStateDetail } from '@/composables/useMicDevices'

export const usePlayerStore = defineStore('player', () => {
  // State
  const currentSong = ref<Song | null>(null)
  const isPlaying = ref(false)
  const partyAudioOwned = ref(false)
  // Set while a Cast device plays for this page (stores/cast.ts). The audio element stays
  // silent then, and every control below goes to the device instead.
  const castLink = shallowRef<CastLink | null>(null)
  const casting = computed(() => castLink.value !== null)
  const castHasNext = ref(false)
  const castHasPrevious = ref(false)
  let localSound = { volume: 0.8, muted: false } // this device's own, while the refs show the Cast device's
  const localAudioBlocked = () => partyAudioOwned.value || casting.value
  let playbackEpoch = 0
  const mayPlay = (epoch: number) => !localAudioBlocked() && epoch === playbackEpoch
  const volume = ref(0.8)
  const isMuted = ref(false)
  const currentTime = ref(0)
  const duration = ref(0)
  const shuffle = ref(true)
  const sequentialOrder = ref<'queue' | 'id-desc'>('queue')
  const repeat = ref<'none' | 'one' | 'all'>('none')
  const queue = ref<Song[]>([])
  // Explicit karaoke requests play in order before the normal/shuffled queue.
  const requestedQueue = ref<Song[]>([])
  const currentIndex = ref(0)
  // The exact next song, decided when the current song starts and preloaded ahead so it's
  // already buffered when the current one ends. -1 = not decided yet. This is what makes
  // background auto-advance work in an installed PWA (which blocks background network
  // fetches): the next track must already be in cache, not fetched at end-of-song.
  const nextUpIndex = ref(-1)
  let readAheadGeneration = 0
  const audioElement = ref<HTMLAudioElement | null>(null)
  // Object URL of the in-memory blob currently driving playback (if the track was played
  // from cache). Revoked when the next track loads so blobs don't leak.
  let currentObjectUrl: string | null = null

  // Karaoke mode: when on, play the vocals-removed instrumental for songs that have one.
  // Persisted so the preference survives reloads. See KARAOKE.md.
  const KARAOKE_MODE_KEY = 'music-player-karaoke-mode'
  const karaokeMode = ref(localStorage.getItem(KARAOKE_MODE_KEY) === 'true')

  const playHistory = ref<Song[]>([]) // Track actually played songs for previous functionality
  
  // Sleep timer state
  const sleepTimer = ref(0) // Default off, user needs to set it explicitly
  const sleepTimerRemaining = ref(0) // Remaining time in seconds
  const sleepTimerInterval = ref<number | null>(null)
  
  // Total playtime tracking
  const totalPlaytime = ref(0) // Total seconds played across all app usage (persisted)
  const sessionPlaytime = ref(0) // Seconds played in the current session — resets to 0 on stop
  const sessionStartTime = ref(0) // When current play session started
  const lastPlayState = ref(false) // Previous playing state
  const playtimeInterval = ref<number | null>(null) // Interval for updating playtime
  
  // Song range filter
  const songRangeMin = ref(0)
  const songRangeMax = ref(0)

  // Network connectivity tracking
  const isOnline = ref(navigator.onLine)
  const networkRetryAttempts = ref(0)
  const maxRetryAttempts = 3
  const retryDelay = 2000 // 2 seconds

  // Background-freeze detection: Android Chrome stops backgrounded audio after ~5 min
  // (battery optimization). We can't read that OS setting, but we can infer it happened
  // by comparing wall-clock time vs playback progress across a background period, and then
  // show a one-time hint pointing the user at Chrome → Battery → Unrestricted.
  const backgroundFreezeDetected = ref(false)
  const FREEZE_HINT_DISMISSED_KEY = 'music-bg-freeze-hint-dismissed'
  let bgHiddenAt = 0        // Date.now() when we were last backgrounded while playing
  let bgPlaytimeAtHide = 0  // totalPlaytime at that moment (counts real playback across songs)

  // Mobile stall handling - debounce to avoid aggressive reloads
  const stallTimeout = ref<number | null>(null)
  const stallDebounceMs = 10000 // Only retry after 10s of sustained stall

  // Fallback end-detection for mobile browsers that don't fire 'ended'
  const endedHandled = ref(false)
  // Tracks the pending timeupdate-fallback timeout — ensures only one is scheduled per song
  const endFallbackTimeout = ref<number | null>(null)

  // Consecutive song-skip failure guard (e.g. many missing MP3 files in a row)
  const consecutiveFailures = ref(0)
  const maxConsecutiveFailures = 15

  // Clear legacy blacklist — it was poisoned by false positives from background mode failures
  localStorage.removeItem('music-player-broken-songs')

  // Prevents pause-event side effects during song transitions (load → play)
  const isTransitioning = ref(false)

  // AbortController for current audio element's event listeners — replaced on each swap
  let currentAudioAbortController: AbortController | null = null

  // Android Chrome can release every mic track yet leave an already-open media output
  // attached to the Bluetooth communication route. Recreate that output after capture.
  const isAndroid = /Android/i.test(navigator.userAgent)
  const MIC_OUTPUT_RESET_KEY = 'music-player-mic-output-reset'
  const MIC_OUTPUT_RESET_DELAY_MS = 1500
  let micCaptureActive = false
  let micOutputResetPending = isAndroid && localStorage.getItem(MIC_OUTPUT_RESET_KEY) === '1'
  let micOutputResetTimer: number | null = null
  let micOutputResetInFlight = false

  /** Compact snapshot of HTMLAudioElement state for debug logs */
  function snapAudio(): string {
    const a = audioElement.value
    if (!a) return 'noAudio'
    return `rs=${a.readyState} ns=${a.networkState} paused=${a.paused} ended=${a.ended} t=${a.currentTime.toFixed(2)}/${(a.duration || 0).toFixed(2)}`
  }

  /**
   * Resolve the audio source URL for a song, honoring karaoke mode.
   *
   * In karaoke mode (and when the song has an instrumental) we always use the network
   * instrumental URL — never the in-memory blob, which holds the *vocal* version preloaded
   * for background playback. Otherwise we prefer the cached blob, falling back to the
   * normal network URL. See KARAOKE.md.
   */
  function sourceUrlFor(song: Song, cachedUrl: string | null): string {
    if (karaokeMode.value && karaokeService.isAvailable(song.id)) {
      return getInstrumentalUrl(song.id)
    }
    return cachedUrl || getMusicUrl(`link.${song.id}.mp3`)
  }

  // Getters
  const progress = computed(() => {
    return duration.value > 0 ? (currentTime.value / duration.value) * 100 : 0
  })

  /** Whether the currently-playing song has a karaoke instrumental available. */
  const karaokeAvailable = computed(() =>
    !!currentSong.value && karaokeService.isAvailable(currentSong.value.id)
  )

  const formattedCurrentTime = computed(() => {
    return formatTime(currentTime.value)
  })

  const formattedDuration = computed(() => {
    return formatTime(duration.value)
  })

  const canPlayNext = computed(() => {
    if (casting.value) return castHasNext.value
    return requestedQueue.value.length > 0 || shuffle.value || (sequentialOrder.value === 'id-desc'
      ? nextIndexCandidates(1).length > 0
      : currentIndex.value < queue.value.length - 1 || repeat.value === 'all')
  })

  const canPlayPrevious = computed(() => {
    if (casting.value) return castHasPrevious.value
    return playHistory.value.length > 0
  })

  const isSleepTimerActive = computed(() => {
    return sleepTimer.value > 0 && sleepTimerRemaining.value > 0
  })

  const formattedSleepTimer = computed(() => {
    if (!isSleepTimerActive.value) return ''
    const minutes = Math.floor(sleepTimerRemaining.value / 60)
    const seconds = sleepTimerRemaining.value % 60
    return `${minutes}:${seconds.toString().padStart(2, '0')}`
  })

  const isSongRangeActive = computed(() => {
    return songRangeMin.value > 0 && songRangeMax.value > 0 && songRangeMax.value >= songRangeMin.value
  })

  const formattedTotalPlaytime = computed(() => {
    const totalSeconds = totalPlaytime.value
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    
    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
    } else {
      return `${minutes}:${seconds.toString().padStart(2, '0')}`
    }
  })

  const formattedSessionPlaytime = computed(() => {
    const totalSeconds = sessionPlaytime.value
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60

    if (hours > 0) {
      return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`
    } else {
      return `${minutes}:${seconds.toString().padStart(2, '0')}`
    }
  })

  // Actions
  function initializeAudio() {
    audioElement.value = new Audio()
    audioElement.value.volume = volume.value
    
    // Load saved settings
    loadTotalPlaytime()
    loadSleepTimer()
    loadSongRange()

    // Fetch the karaoke manifest (which songs have instrumentals) in the background.
    karaokeService.ensureLoaded()
    
    // Setup network connectivity listeners
    setupNetworkListeners()
    
    // Setup audio event listeners
    setupAudioEventListeners(audioElement.value)
  }

  /** Point the audio element at a song, from memory when it was preloaded. Does not play it. */
  function loadSource(song: Song) {
    const audio = audioElement.value
    if (!audio) return
    debugLogger.info('PLAYER', `Loading #${song.id} into the active audio element`)
    audio.pause()
    const cachedUrl = audioCacheService.takeCachedUrl(song.id)
    const useKaraoke = karaokeMode.value && karaokeService.isAvailable(song.id)
    debugLogger.info('PLAYER', `#${song.id} source: ${useKaraoke ? 'KARAOKE INSTRUMENTAL ♪' : cachedUrl ? 'IN-MEMORY BLOB ✓' : 'NETWORK (not preloaded in time)'}`)
    audio.src = sourceUrlFor(song, cachedUrl)
    audio.load()
    audio.currentTime = 0
    // Release the previous track's in-memory blob now that we've switched off it
    if (currentObjectUrl && currentObjectUrl !== audio.src) {
      try { URL.revokeObjectURL(currentObjectUrl) } catch { /* already revoked */ }
    }
    // Only the original (non-karaoke) blob is owned here; in karaoke mode we used the
    // network instrumental and the cached blob (if any) was already taken from the cache.
    currentObjectUrl = useKaraoke ? null : cachedUrl
    if (useKaraoke && cachedUrl) {
      try { URL.revokeObjectURL(cachedUrl) } catch { /* already revoked */ }
    }
  }

  async function playSongFromHistory(song: Song) {
    if (partyAudioOwned.value) return
    ++playbackEpoch
    const generation = ++readAheadGeneration
    nextUpIndex.value = -1
    debugLogger.info('PLAYER', `playSongFromHistory #${song.id} "${song.title}"`)
    // This function plays a song from history without adding it to history again
    isTransitioning.value = true
    lastPlayState.value = true
    currentSong.value = song
    endedHandled.value = false
    if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }

    if (audioElement.value) {
      // Reset time and duration when switching songs
      currentTime.value = 0
      duration.value = 0

      debugLogger.info('PLAYER', `isTransitioning=true — loading #${song.id}`)
      try {
        // Check if we have a cached version of this song
        // Reuse the same audio element and prefer the fully-downloaded in-memory copy
        // (object URL) of this song, so it plays start-to-finish with NO network. That's
        // what makes background auto-advance reliable in an installed PWA, where the OS
        // throttles network once backgrounded (an un-cached track stalls on load or
        // mid-song). Falls back to the normal URL if it wasn't preloaded in time.
        loadSource(song)

        debugLogger.info('PLAYER', `Calling play() for #${song.id}`)
        await play()
      } finally {
        isTransitioning.value = false
        debugLogger.info('PLAYER', 'isTransitioning=false')
      }

      // Trigger read-ahead caching for upcoming songs
      if (generation === readAheadGeneration) await triggerReadAheadCache()
    } else {
      isTransitioning.value = false
      debugLogger.error('PLAYER', 'playSongFromHistory: audioElement is null!')
    }
  }

  async function playSong(song: Song, songQueue?: Song[], index?: number) {
    if (partyAudioOwned.value) return
    ++playbackEpoch
    const generation = ++readAheadGeneration
    nextUpIndex.value = -1
    debugLogger.info('PLAYER', `playSong #${song.id} "${song.title}"`)
    if (songQueue) {
      // Dig imports insert and sort the library in place. Keep queue positions stable.
      queue.value = [...songQueue]
      currentIndex.value = index !== undefined && songQueue[index]?.id === song.id
        ? index : songQueue.findIndex(item => item.id === song.id)
    }

    // Add current song to history before switching to new song
    if (currentSong.value && currentSong.value.id !== song.id) {
      playHistory.value.push(currentSong.value)

      // Keep history to a reasonable size (last 50 songs)
      // In shuffle mode, we only keep the last song for previous functionality
      const maxHistorySize = shuffle.value ? 1 : 50
      if (playHistory.value.length > maxHistorySize) {
        playHistory.value = playHistory.value.slice(-maxHistorySize)
      }
    }

    // Use cached title if available (titles are loaded at startup and cached in localStorage)
    if (song.title.startsWith('Song ')) {
      const cached = songService.getCachedTitle(song.id)
      if (cached) {
        song = { ...song, title: cached }
      }
    }

    if (castLink.value) {
      currentSong.value = song
      currentTime.value = 0
      duration.value = song.duration || 0
      isPlaying.value = true
      castLink.value.send('play', () => ({ song: castSong(song), start: 0, ...castOrder() }))
      return
    }

    // Mark transition early — before any async work — so the pause event from the
    // previous song's 'ended' doesn't reset lastPlayState to false
    isTransitioning.value = true
    lastPlayState.value = true

    currentSong.value = song
    endedHandled.value = false
    if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }

    if (audioElement.value) {
      // Reset time and duration when switching songs
      currentTime.value = 0
      duration.value = 0

      debugLogger.info('PLAYER', `isTransitioning=true — loading #${song.id}`)
      try {
        // Reuse the same audio element and prefer the fully-downloaded in-memory copy
        // (object URL) of this song, so it plays start-to-finish with NO network. That's
        // what makes background auto-advance reliable in an installed PWA, where the OS
        // throttles network once backgrounded (an un-cached track stalls on load or
        // mid-song). Falls back to the normal URL if it wasn't preloaded in time.
        loadSource(song)

        debugLogger.info('PLAYER', `Calling play() for #${song.id}`)
        await play()
      } finally {
        isTransitioning.value = false
        debugLogger.info('PLAYER', 'isTransitioning=false')
      }

      // Trigger read-ahead caching for upcoming songs
      if (generation === readAheadGeneration) await triggerReadAheadCache()
    } else {
      isTransitioning.value = false
      debugLogger.error('PLAYER', 'playSong: audioElement is null!')
    }
  }

  async function play() {
    if (castLink.value) {
      if (partyAudioOwned.value || !currentSong.value) return
      isPlaying.value = true
      castLink.value.send('resume')
      return
    }
    const epoch = playbackEpoch
    if (!mayPlay(epoch)) return
    if (!audioElement.value || !currentSong.value) {
      debugLogger.error('PLAYER', 'play(): audioElement or currentSong is null')
      return
    }
    debugLogger.info('PLAYER', `play() called — ${snapAudio()}`)
    try {
      await audioElement.value.play()
      debugLogger.info('PLAYER', 'play() succeeded ✓')
      updateMediaSession()
    } catch (error) {
      if (!mayPlay(epoch)) return
      if (error instanceof Error && error.name === 'AbortError') {
        debugLogger.warn('PLAYER', 'play(): AbortError — src changed while play was pending, waiting for canplay')
        await new Promise<void>((resolve) => {
          const onReady = () => {
            audioElement.value?.removeEventListener('canplay', onReady)
            resolve()
          }
          audioElement.value?.addEventListener('canplay', onReady, { once: true })
          setTimeout(resolve, 3000)
        })
        if (!mayPlay(epoch)) return
        try {
          await audioElement.value!.play()
          debugLogger.info('PLAYER', 'play() retry after AbortError succeeded ✓')
          updateMediaSession()
        } catch (e2) {
          debugLogger.error('PLAYER', `play() retry after AbortError FAILED: ${String(e2)}`)
          isPlaying.value = false
        }
        return
      }
      debugLogger.error('PLAYER', `play() error: ${String(error)}`)
      console.error('Failed to play audio:', error)
      isPlaying.value = false
      if (error instanceof Error && error.name === 'NotAllowedError') {
        debugLogger.warn('PLAYER', 'play(): NotAllowedError — retrying in 500ms')
        await new Promise(resolve => setTimeout(resolve, 500))
        if (!mayPlay(epoch)) return
        try {
          await audioElement.value!.play()
          debugLogger.info('PLAYER', 'play() retry after NotAllowedError succeeded ✓')
          updateMediaSession()
        } catch (retryError) {
          debugLogger.error('PLAYER', `play() retry after NotAllowedError FAILED: ${String(retryError)}`)
        }
      }
    }
  }

  function pause() {
    ++playbackEpoch
    lastPlayState.value = false
    isPlaying.value = false
    stopPlaytimeTracking()
    stopSleepTimerCountdown()
    // Explicit stop ends the current session — the session counter restarts at 0
    // next time playback begins.
    sessionPlaytime.value = 0
    castLink.value?.send('pause')
    if (audioElement.value) {
      audioElement.value.pause()
    }
  }

  function stopPlayback() {
    pause()
    if (castLink.value) { seek(0); return }
    if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }
    if (audioElement.value?.readyState && audioElement.value.readyState >= 1) audioElement.value.currentTime = 0
    currentTime.value = 0
    endedHandled.value = false
  }

  function enqueueSong(song: Song) {
    return enqueueSongs([song]).length > 0
  }

  function enqueueSongs(songs: Song[]): number[] {
    if (partyAudioOwned.value) return []
    const requestedIds = new Set(requestedQueue.value.map(song => song.id))
    const queueIds = new Set(queue.value.map(song => song.id)), added: number[] = []
    for (const song of songs) {
      if (requestedIds.has(song.id)) continue
      if (requestedQueue.value.length >= 50) break
      if (!queueIds.has(song.id)) { queue.value.push(song); queueIds.add(song.id) }
      requestedQueue.value.push(song); requestedIds.add(song.id); added.push(song.id)
    }
    if (added.length) orderChanged()
    return added
  }

  function removeQueuedSong(songId: number) {
    requestedQueue.value = requestedQueue.value.filter(song => song.id !== songId)
    orderChanged()
  }

  function setPartyAudioOwnership(owned: boolean) {
    if (partyAudioOwned.value === owned) return
    partyAudioOwned.value = owned
    if (owned) {
      ++readAheadGeneration
      nextUpIndex.value = -1
      isTransitioning.value = false
      bgHiddenAt = 0
      cancelScheduledMicOutputReset()
      if (stallTimeout.value) { clearTimeout(stallTimeout.value); stallTimeout.value = null }
      if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }
      pause()
      if ('mediaSession' in navigator) {
        for (const action of ['play', 'pause', 'nexttrack', 'previoustrack'] as MediaSessionAction[]) {
          navigator.mediaSession.setActionHandler(action, null)
        }
        navigator.mediaSession.metadata = null
        navigator.mediaSession.playbackState = 'none'
        try { navigator.mediaSession.setPositionState() } catch { /* Older browsers. */ }
      }
    } else {
      // Preserve the solo queue and position, but require an explicit Play after leaving.
      updateMediaSession()
      if (micOutputResetPending && !micCaptureActive) scheduleMicOutputReset()
    }
  }

  async function togglePlay() {
    if (isPlaying.value) {
      pause()
    } else {
      await play()
    }
  }

  function isSongInRange(song: Song): boolean {
    if (!isSongRangeActive.value) return true
    return song.id >= songRangeMin.value && song.id <= songRangeMax.value
  }

  /**
   * Decides which queue index plays next, honouring shuffle / repeat / song-range.
   * Returns -1 when there is no next song (end of queue with repeat off, nothing
   * eligible). Called both to advance and — ahead of time — to preload the next track.
   */
  function pickNextIndex(): number {
    if (queue.value.length === 0) return -1

    if (shuffle.value) {
      const eligibleIndices = queue.value
        .map((song, idx) => ({ song, idx }))
        .filter(({ song }) => isSongInRange(song))
        .map(({ idx }) => idx)
      if (eligibleIndices.length === 0) return -1
      return eligibleIndices[Math.floor(Math.random() * eligibleIndices.length)]
    }

    return nextIndexCandidates(1)[0] ?? -1
  }

  async function nextSong() {
    if (partyAudioOwned.value) return
    if (castLink.value) { castLink.value.send('next'); return }
    const requested = requestedQueue.value.shift()
    if (requested) {
      ++readAheadGeneration
      nextUpIndex.value = -1
      currentIndex.value = queue.value.findIndex(song => song.id === requested.id)
      await playSong(requested)
      return
    }
    debugLogger.info('PLAYER', `nextSong called — currentIndex=${currentIndex.value} shuffle=${shuffle.value} canNext=${canPlayNext.value}`, snapAudio())

    // Sequential playback follows the queue even if the next download failed.
    // Shuffle reuses its preloaded selection for reliable background playback.
    let nextIndex = shuffle.value ? nextUpIndex.value : pickNextIndex()
    ++readAheadGeneration
    nextUpIndex.value = -1
    if (nextIndex < 0 || nextIndex >= queue.value.length || !isSongInRange(queue.value[nextIndex])) {
      nextIndex = pickNextIndex()
    }

    if (nextIndex < 0) {
      debugLogger.warn('PLAYER', 'nextSong: no next song — stopping')
      sessionPlaytime.value = 0
      return
    }

    currentIndex.value = nextIndex
    const targetSong = queue.value[nextIndex]
    debugLogger.info('PLAYER', `nextSong: advancing to index=${nextIndex} song=#${targetSong?.id} "${targetSong?.title}"`)

    // Reset network retry attempts for new song
    networkRetryAttempts.value = 0

    try {
      await playSong(targetSong)
    } catch (error) {
      debugLogger.error('PLAYER', 'nextSong: playSong threw', String(error))
      console.error('Failed to play next song:', error)

      // If we're offline, don't keep trying
      if (!isOnline.value) {
        debugLogger.warn('NET', 'Device offline — waiting for connection')
        return
      }

      // If online but failed, try to retry or skip
      handleNetworkRetry()
    }
  }

  async function previousSong() {
    if (partyAudioOwned.value) return
    if (castLink.value) { castLink.value.send('previous'); return }
    if (!canPlayPrevious.value || playHistory.value.length === 0) return

    // Get the last played song from history
    const previousSong = playHistory.value.pop()
    if (!previousSong) return

    // Find the song in the current queue to set the correct index
    const songIndex = queue.value.findIndex(song => song.id === previousSong.id)
    if (songIndex !== -1) {
      currentIndex.value = songIndex
    }

    // Play the previous song without adding it back to history
    // (since it was already played before)
    await playSongFromHistory(previousSong)
  }

  function seek(time: number) {
    if (castLink.value) {
      currentTime.value = time
      castLink.value.send('seek', { time })
      return
    }
    if (audioElement.value) {
      audioElement.value.currentTime = time
      currentTime.value = time
    }
  }

  /**
   * Toggle karaoke (instrumental) mode. The preference is persisted and applies to all
   * songs that have an instrumental. If a song is currently playing and it has an
   * instrumental, the audio source is swapped live, preserving playback position and
   * play/pause state. See KARAOKE.md.
   */
  /** Set karaoke mode explicitly and persist it (no live swap — for fresh playback). */
  function setKaraokeMode(value: boolean) {
    karaokeMode.value = value
    localStorage.setItem(KARAOKE_MODE_KEY, String(value))
    if (casting.value) orderChanged()
  }

  async function toggleKaraoke() {
    if (partyAudioOwned.value) return
    karaokeMode.value = !karaokeMode.value
    localStorage.setItem(KARAOKE_MODE_KEY, String(karaokeMode.value))
    if (castLink.value) { castLink.value.send('karaoke', { karaoke: karaokeMode.value }); return }

    const audio = audioElement.value
    const song = currentSong.value
    // Mode flag is flipped regardless; only swap live when the current song actually has
    // an instrumental to switch to/from.
    if (!audio || !song || !karaokeService.isAvailable(song.id)) return

    const newSrc = karaokeMode.value
      ? getInstrumentalUrl(song.id)
      : getMusicUrl(`link.${song.id}.mp3`)
    if (audio.src === newSrc) return

    const wasPlaying = !audio.paused && !audio.ended
    const resumeAt = audio.currentTime || currentTime.value

    isTransitioning.value = true
    const restore = () => {
      try { audio.currentTime = resumeAt } catch { /* not seekable yet */ }
      currentTime.value = resumeAt
    }
    audio.addEventListener('loadedmetadata', restore, { once: true })

    // Drop any in-memory blob we were playing — we're switching to a network source.
    if (currentObjectUrl) {
      try { URL.revokeObjectURL(currentObjectUrl) } catch { /* already revoked */ }
      currentObjectUrl = null
    }

    audio.src = newSrc
    audio.load()
    audio.currentTime = resumeAt
    if (wasPlaying) {
      await play()
    }
    isTransitioning.value = false
  }

  function setVolume(newVolume: number) {
    volume.value = Math.max(0, Math.min(1, newVolume))
    if (castLink.value) {
      if (volume.value > 0) isMuted.value = false
      castLink.value.send('volume', { level: volume.value, muted: isMuted.value })
      return
    }
    if (volume.value > 0) {
      isMuted.value = false
    }
    if (audioElement.value) {
      audioElement.value.volume = volume.value
      audioElement.value.muted = isMuted.value || recordingDuck
    }
  }

  function toggleMute() {
    isMuted.value = !isMuted.value
    if (castLink.value) { castLink.value.send('volume', { muted: isMuted.value }); return }
    if (audioElement.value) {
      audioElement.value.muted = isMuted.value || recordingDuck
    }
  }

  // While the karaoke recorder runs, ITS context plays the instrumental to the speakers;
  // the main element is muted meanwhile — two near-synced copies phase against each other
  // and sound like a dramatic quality drop. User mute state is preserved underneath.
  let recordingDuck = false
  function setRecordingDuck(on: boolean) {
    recordingDuck = on
    if (audioElement.value) {
      audioElement.value.muted = on || isMuted.value
    }
  }

  function cancelScheduledMicOutputReset() {
    if (micOutputResetTimer !== null) {
      clearTimeout(micOutputResetTimer)
      micOutputResetTimer = null
    }
  }

  function scheduleMicOutputReset() {
    if (!isAndroid) return
    micOutputResetPending = true
    localStorage.setItem(MIC_OUTPUT_RESET_KEY, '1')
    if (localAudioBlocked() || document.hidden || micOutputResetInFlight) return

    cancelScheduledMicOutputReset()
    micOutputResetTimer = window.setTimeout(() => {
      micOutputResetTimer = null
      rebuildAudioOutputAfterMic().catch((error) => {
        debugLogger.error('AUDIO', 'Bluetooth output reset failed: ' + String(error))
      })
    }, MIC_OUTPUT_RESET_DELAY_MS)
  }

  function waitForMetadata(audio: HTMLAudioElement): Promise<void> {
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        audio.removeEventListener('loadedmetadata', done)
        audio.removeEventListener('error', done)
        resolve()
      }
      const timer = window.setTimeout(done, 3000)
      audio.addEventListener('loadedmetadata', done)
      audio.addEventListener('error', done)
    })
  }

  /**
   * Rebuild the media output after Chrome has had time to leave Android communication mode.
   * A new HTMLAudioElement creates the fresh media session that opening YouTube otherwise
   * creates, while preserving the current source, position, volume and play state.
   */
  async function rebuildAudioOutputAfterMic() {
    if (localAudioBlocked() || !isAndroid || document.hidden || micOutputResetInFlight || !micOutputResetPending) return
    const epoch = playbackEpoch

    const oldAudio = audioElement.value
    const song = currentSong.value
    const source = oldAudio?.currentSrc || oldAudio?.src || ''
    // Keep the dirty marker until a real output exists. If the page was reopened before a
    // song loaded, the first 'playing' event below will schedule another attempt.
    if (!oldAudio || !song || !source) return

    micOutputResetPending = false
    micOutputResetInFlight = true
    const songId = song.id
    const resumeAt = oldAudio.currentTime || currentTime.value
    const shouldResume = !oldAudio.paused && !oldAudio.ended
    const freshAudio = new Audio()
    freshAudio.preload = oldAudio.preload || 'auto'
    freshAudio.playbackRate = oldAudio.playbackRate
    if (oldAudio.crossOrigin) freshAudio.crossOrigin = oldAudio.crossOrigin

    // Install listeners on the replacement first; this aborts the old element's listeners,
    // so deliberately stopping its pipeline cannot trigger pause/error recovery handlers.
    transferAudioEventListeners(oldAudio, freshAudio)
    audioElement.value = freshAudio

    try {
      oldAudio.pause()
      oldAudio.removeAttribute('src')
      oldAudio.load()

      // Give Android a short output-free window after Chromium drops MODE_IN_COMMUNICATION.
      await new Promise(resolve => setTimeout(resolve, 100))
      if (audioElement.value !== freshAudio || currentSong.value?.id !== songId) return

      const metadataReady = waitForMetadata(freshAudio)
      freshAudio.src = source
      freshAudio.load()
      await metadataReady
      if (audioElement.value !== freshAudio || currentSong.value?.id !== songId) return

      const maxPosition = Number.isFinite(freshAudio.duration)
        ? Math.max(0, freshAudio.duration - 0.05)
        : resumeAt
      const restoredPosition = Math.min(Math.max(0, resumeAt), maxPosition)
      try { freshAudio.currentTime = restoredPosition } catch { /* metadata may still be sparse */ }
      currentTime.value = restoredPosition
      freshAudio.volume = volume.value
      freshAudio.muted = isMuted.value || recordingDuck

      if (shouldResume && mayPlay(epoch)) await play()
      debugLogger.info('AUDIO', 'Bluetooth output rebuilt after mic release — ' + snapAudio())
    } finally {
      micOutputResetInFlight = false
      if (!micCaptureActive) {
        localStorage.removeItem(MIC_OUTPUT_RESET_KEY)
      }
      if (micOutputResetPending && !micCaptureActive && !document.hidden) {
        scheduleMicOutputReset()
      }
    }
  }

  function handleMicCaptureState(event: Event) {
    if (!isAndroid) return
    const active = (event as CustomEvent<MicCaptureStateDetail>).detail?.active === true
    micCaptureActive = active
    if (active) {
      cancelScheduledMicOutputReset()
      micOutputResetPending = false
      localStorage.setItem(MIC_OUTPUT_RESET_KEY, '1')
      return
    }
    scheduleMicOutputReset()
  }

  function toggleShuffle() {
    sequentialOrder.value = 'queue'
    shuffle.value = !shuffle.value
    
    // When shuffle mode changes, trigger new cache predictions
    if (currentSong.value) {
      orderChanged()
    }
  }

  function setPlaybackOrder(order: 'random' | 'id-desc') {
    if (partyAudioOwned.value) return
    // Explicit ID order covers the catalog. A range restored from an older session
    // otherwise silently jumps from a newly selected high ID back to its saved max.
    if (order === 'id-desc') {
      songRangeMin.value = 0; songRangeMax.value = 0
      saveSongRange()
    }
    sequentialOrder.value = order === 'id-desc' ? 'id-desc' : 'queue'
    shuffle.value = order === 'random'
    if (repeat.value === 'one') repeat.value = 'none'
    ++readAheadGeneration
    nextUpIndex.value = -1
    if (currentSong.value) orderChanged()
  }

  function toggleRepeat() {
    switch (repeat.value) {
      case 'none':
        repeat.value = 'all'
        break
      case 'all':
        repeat.value = 'one'
        break
      case 'one':
        repeat.value = 'none'
        break
    }
    
    // When repeat mode changes, trigger new cache predictions
    if (currentSong.value) {
      orderChanged()
    }
  }

  async function handleSongEnd() {
    if (localAudioBlocked()) return
    // Prevent duplicate handling (from both 'ended' event and timeupdate fallback)
    if (endedHandled.value) {
      debugLogger.warn('PLAYER', 'handleSongEnd SKIPPED — already handled', snapAudio())
      return
    }
    endedHandled.value = true
    debugLogger.info('PLAYER', `handleSongEnd called — repeat=${repeat.value}`, snapAudio())

    if (repeat.value === 'one' && requestedQueue.value.length === 0) {
      debugLogger.info('PLAYER', 'Repeat=one: restarting current song')
      await play()
    } else {
      await nextSong()
    }
  }
  
  function setupNetworkListeners() {
    window.addEventListener(MIC_CAPTURE_STATE_EVENT, handleMicCaptureState)
    // Listen for online/offline events
    window.addEventListener('online', () => {
      isOnline.value = true
      networkRetryAttempts.value = 0
      console.log('Network connection restored')

      // If we were playing and got disconnected, try to resume
      if (lastPlayState.value && !isPlaying.value && currentSong.value) {
        console.log('Attempting to resume playback after network restore')
        handleNetworkReconnect()
      }
    })

    window.addEventListener('offline', () => {
      isOnline.value = false
      console.log('Network connection lost')
    })

    // Handle app returning to foreground — mobile browsers can suspend audio in background
    document.addEventListener('visibilitychange', () => {
      if (localAudioBlocked()) return
      const hidden = document.hidden
      debugLogger.info('VIS', `visibilitychange — hidden=${hidden} lastPlayState=${lastPlayState.value} ${snapAudio()}`)

      if (hidden) {
        // Record where we were so we can tell, on return, whether the page got frozen
        if (lastPlayState.value && audioElement.value) {
          bgHiddenAt = Date.now()
          bgPlaytimeAtHide = totalPlaytime.value
        } else {
          bgHiddenAt = 0
        }
        return
      }

      // A hidden/PWA page cannot safely restart playback. Do it after it becomes visible.
      if (micOutputResetPending && !micCaptureActive) scheduleMicOutputReset()

      // Returning to foreground: did playback freeze while we were away? Compare real
      // elapsed time against actual playback time (totalPlaytime advances ~1/s only while
      // audio is really playing, and keeps counting across song changes; it stops if the
      // page was frozen). A big shortfall after a long background period means the OS
      // throttled us — surface the Chrome "Unrestricted" hint once.
      if (bgHiddenAt > 0 && lastPlayState.value) {
        const wall = (Date.now() - bgHiddenAt) / 1000
        const played = totalPlaytime.value - bgPlaytimeAtHide
        bgHiddenAt = 0
        const isAndroid = /Android/i.test(navigator.userAgent)
        if (isAndroid && wall > 240 && wall - played > 45 &&
            !localStorage.getItem(FREEZE_HINT_DISMISSED_KEY)) {
          debugLogger.warn('VIS', `background freeze detected: ${wall.toFixed(0)}s elapsed, only ${played.toFixed(0)}s played`)
          backgroundFreezeDetected.value = true
        }
      }

      if (!audioElement.value || !currentSong.value || isTransitioning.value) return

      const audio = audioElement.value

      // If we were playing but audio is in error state (background mode on Android Chrome
      // fails all audio loads), reload and play the current song now that we're visible.
      if (lastPlayState.value && audio.error) {
        debugLogger.warn('VIS', `Foreground: audio has error code=${audio.error.code} — reloading current song`)
        playSong(currentSong.value).catch(err => {
          debugLogger.error('VIS', `Failed to reload song on foreground: ${String(err)}`)
        })
        return
      }

      // If we were playing but audio source never loaded (network throttled in background:
      // readyState 0=HAVE_NOTHING, paused=false — stuck), reload the current song.
      if (lastPlayState.value && !audio.paused && audio.readyState < 3) {
        debugLogger.warn('VIS', `Foreground: audio stalled at rs=${audio.readyState} — reloading current song`)
        playSong(currentSong.value).catch(err => {
          debugLogger.error('VIS', `Failed to reload stalled song on foreground: ${String(err)}`)
        })
        return
      }

      // If we were playing but browser paused audio (e.g. device locked), resume
      if (lastPlayState.value && audio.paused) {
        debugLogger.warn('VIS', 'Foreground: audio was paused by browser — resuming')
        play().catch(err => {
          debugLogger.error('VIS', `Failed to resume on foreground: ${String(err)}`)
        })
        return
      }

      // Fallback: song ended in background but 'ended' event never fired (rare browser quirk)
      const dur = audio.duration
      if (dur && isFinite(dur) && dur > 0 && audio.currentTime >= dur - 1 && !endedHandled.value) {
        debugLogger.warn('VIS', `Foreground: song ended while in background but 'ended' never fired — advancing`)
        handleSongEnd().catch(e => console.error('handleSongEnd error:', e))
        return
      }

      debugLogger.info('VIS', `Foreground: no action needed — paused=${audio.paused} lastPlay=${lastPlayState.value} endedHandled=${endedHandled.value}`)
    })
  }
  
  function handleAudioError(error: MediaError) {
    if (localAudioBlocked()) return
    const epoch = playbackEpoch
    // MediaError codes:
    // 1 = MEDIA_ERR_ABORTED - fetching aborted by user
    // 2 = MEDIA_ERR_NETWORK - network error
    // 3 = MEDIA_ERR_DECODE - decode error
    // 4 = MEDIA_ERR_SRC_NOT_SUPPORTED - source not supported
    
    if (error.code === MediaError.MEDIA_ERR_NETWORK) {
      debugLogger.warn('PLAYER', 'MEDIA_ERR_NETWORK — attempting retry')
      handleNetworkRetry()
    } else if (error.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
      consecutiveFailures.value++
      debugLogger.warn('PLAYER', `MEDIA_ERR_SRC_NOT_SUPPORTED — consecutiveFailures=${consecutiveFailures.value}/${maxConsecutiveFailures}`)
      if (consecutiveFailures.value >= maxConsecutiveFailures) {
        // Don't give up — wait and retry so background playback can recover
        debugLogger.error('PLAYER', `Too many consecutive failures (${consecutiveFailures.value}), cooldown 10s then retry`)
        consecutiveFailures.value = 0
        setTimeout(() => { if (mayPlay(epoch)) nextSong().catch(e => console.error(e)) }, 10_000)
        return
      }
      // Skip to next song quickly
      setTimeout(() => { if (mayPlay(epoch)) nextSong().catch(e => console.error(e)) }, 50)
    }
  }
  
  async function handleNetworkRetry() {
    const epoch = playbackEpoch
    if (!mayPlay(epoch)) return
    if (networkRetryAttempts.value >= maxRetryAttempts) {
      console.log('Max retry attempts reached, giving up')
      return
    }
    
    networkRetryAttempts.value++
    console.log(`Network retry attempt ${networkRetryAttempts.value}/${maxRetryAttempts}`)
    
    // Wait before retrying
    await new Promise(resolve => setTimeout(resolve, retryDelay))
    if (!mayPlay(epoch)) return
    
    if (currentSong.value && audioElement.value) {
      const currentTimeBeforeRetry = currentTime.value
      
      try {
        // Reload the audio source
        audioElement.value.load()
        
        // Try to seek back to where we were
        if (currentTimeBeforeRetry > 0) {
          audioElement.value.currentTime = currentTimeBeforeRetry
        }
        
        // If we were playing, try to resume
        if (lastPlayState.value) {
          await play()
        }
      } catch (error) {
        if (!mayPlay(epoch)) return
        console.error('Retry failed:', error)
        
        // If this was the last attempt and we're in auto-play mode, try next song
        if (networkRetryAttempts.value >= maxRetryAttempts) {
          console.log('All retries failed, attempting to play next song')
          setTimeout(() => { if (mayPlay(epoch)) nextSong() }, 1000)
        }
      }
    }
  }
  
  async function handleNetworkReconnect() {
    const epoch = playbackEpoch
    if (!mayPlay(epoch) || !lastPlayState.value) return
    if (currentSong.value && audioElement.value) {
      try {
        // Reload the current song
        audioElement.value.src = getMusicUrl(`link.${currentSong.value.id}.mp3`)
        audioElement.value.load()
        
        // Wait a bit for the connection to stabilize
        await new Promise(resolve => setTimeout(resolve, 1000))
        
        // A route change or explicit pause cancels this reconnect attempt.
        if (!mayPlay(epoch)) return
        await play()
      } catch (error) {
        console.error('Failed to resume after network reconnect:', error)
      }
    }
  }

  /**
   * Transfers event listeners from old audio element to new audio element
   */
  function transferAudioEventListeners(oldAudio: HTMLAudioElement, newAudio: HTMLAudioElement) {
    // Copy volume and mute state
    newAudio.volume = oldAudio.volume
    newAudio.muted = oldAudio.muted
    
    // The event listeners are already set up in initializeAudio()
    // We just need to make sure the new element has them
    setupAudioEventListeners(newAudio)
  }
  
  /**
   * Sets up event listeners for an audio element.
   * Uses AbortController so old listeners are cleanly removed when the audio element is swapped.
   */
  function setupAudioEventListeners(audio: HTMLAudioElement) {
    // Abort and replace the previous controller — this removes all listeners from the old element
    if (currentAudioAbortController) {
      currentAudioAbortController.abort()
    }
    currentAudioAbortController = new AbortController()
    const { signal } = currentAudioAbortController

    audio.addEventListener('loadedmetadata', () => {
      if (casting.value) return
      duration.value = audio.duration || 0
      networkRetryAttempts.value = 0
      updateMediaPositionState()
      debugLogger.info('AUDIO', `loadedmetadata — duration=${audio.duration?.toFixed(2)}s`)

      // Cache real duration and update songs store
      if (currentSong.value && audio.duration && isFinite(audio.duration)) {
        const roundedDuration = Math.round(audio.duration)
        songService.cacheDuration(currentSong.value.id, audio.duration)
        if (currentSong.value.duration !== roundedDuration) {
          currentSong.value = { ...currentSong.value, duration: roundedDuration }
        }
        // Update the song in the library so duration shows correctly
        import('@/stores/songs').then(({ useSongsStore }) => {
          useSongsStore().updateSongDuration(currentSong.value!.id, roundedDuration)
        })
      }
    }, { signal })

    let lastLoggedSecond = -1
    let lastPositionSecond = -1
    audio.addEventListener('timeupdate', () => {
      if (casting.value) return
      currentTime.value = audio.currentTime || 0

      // Keep the OS media-session position fresh (throttled to ~1/s) so background
      // playback is recognized as live media on stricter Android battery managers.
      const sec = Math.floor(audio.currentTime)
      if (sec !== lastPositionSecond) {
        lastPositionSecond = sec
        updateMediaPositionState()
      }

      // Log progress periodically and near the end (debug only)
      if (isDebugMode) {
        const t = Math.floor(audio.currentTime)
        const dur = audio.duration || 0
        const remaining = dur - audio.currentTime
        if (t !== lastLoggedSecond && (t % 15 === 0 || remaining < 10)) {
          lastLoggedSecond = t
          debugLogger.info('AUDIO', `timeupdate t=${audio.currentTime.toFixed(1)}s remaining=${remaining.toFixed(1)}s endedHandled=${endedHandled.value}`)
        }
      }

      // Fallback end-detection for mobile browsers that may not fire 'ended'
      // Guard: only schedule one timeout per song (timeupdate fires many times near end)
      const dur = audio.duration
      if (dur && isFinite(dur) && dur > 0 && audio.currentTime >= dur - 0.5 && !endedHandled.value && !endFallbackTimeout.value) {
        debugLogger.warn('AUDIO', `timeupdate fallback scheduled — within 0.5s of end`)
        endFallbackTimeout.value = window.setTimeout(() => {
          endFallbackTimeout.value = null
          if (endedHandled.value) return // 'ended' already handled it
          if (!audio.duration || audio.currentTime < audio.duration - 0.5) return // song moved on
          if (document.hidden) {
            // Still in background — do NOT advance here. The visibilitychange handler
            // will call handleSongEnd() when the user returns to the foreground.
            debugLogger.warn('AUDIO', 'timeupdate fallback: still in background — deferring to foreground')
            return
          }
          debugLogger.warn('AUDIO', 'timeupdate fallback: ended event never fired — forcing handleSongEnd')
          handleSongEnd().catch(e => console.error('handleSongEnd error:', e))
        }, 1500)
      }
    }, { signal })

    audio.addEventListener('ended', () => {
      // Cancel the timeupdate fallback — ended fired, no need for the backup timer
      if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }
      debugLogger.info('AUDIO', `ended event fired — hidden=${document.hidden} ${snapAudio()}`)
      // Always advance immediately — iOS allows background audio and will play the next song
      // in background. The 50ms skip delay + 15-failure limit prevents runaway cascades.
      handleSongEnd().catch(e => console.error('handleSongEnd error:', e))
    }, { signal })

    audio.addEventListener('error', (e) => {
      const err = (e.target as HTMLAudioElement).error
      if (err) {
        debugLogger.error('AUDIO', `error event code=${err.code} msg=${err.message}`, snapAudio())
        handleAudioError(err)
      }
    }, { signal })

    audio.addEventListener('stalled', () => {
      debugLogger.warn('AUDIO', `stalled — ${snapAudio()}`)
      if (!isOnline.value) {
        debugLogger.warn('NET', 'stalled but device is offline')
        return
      }
      // Debounce: only retry if stalled for a sustained period (avoids disrupting
      // normal mobile buffering which fires stalled events frequently)
      if (stallTimeout.value) return // already waiting
      stallTimeout.value = window.setTimeout(() => {
        stallTimeout.value = null
        // Only retry if audio is still stalled (networkState 2 = NETWORK_LOADING but no data)
        if (audio.readyState < 3 && !audio.paused && isOnline.value) {
          console.warn('Sustained stall detected, attempting retry')
          handleNetworkRetry()
        }
      }, stallDebounceMs)
    }, { signal })

    // Clear stall timeout when data arrives (stall resolved naturally)
    audio.addEventListener('progress', () => {
      if (stallTimeout.value) {
        clearTimeout(stallTimeout.value)
        stallTimeout.value = null
      }
    }, { signal })

    audio.addEventListener('playing', () => {
      if (localAudioBlocked()) { audio.pause(); return }
      if (stallTimeout.value) {
        clearTimeout(stallTimeout.value)
        stallTimeout.value = null
      }
      // Reset failure streak — audio is actually decoding, so the file exists and is valid
      consecutiveFailures.value = 0
      // Start playtime tracking here (not on 'play') so we only count real audio output
      startPlaytimeTracking()
      // Start sleep timer countdown here so it only ticks against real playback,
      // not against the cascade of instant-fail 'play' events for missing files
      if (sleepTimer.value > 0 && sleepTimerRemaining.value > 0 && !sleepTimerInterval.value) {
        startSleepTimerCountdown()
      }
      debugLogger.info('AUDIO', `playing event (audio decoding) — consecutiveFailures reset — ${snapAudio()}`)

      // A previous page may have closed while Android was still leaving communication mode.
      // Once playback exists again, recreate it if the persisted dirty marker is present.
      if (micOutputResetPending && !micCaptureActive && !micOutputResetInFlight) {
        scheduleMicOutputReset()
      }
    }, { signal })

    audio.addEventListener('play', () => {
      if (localAudioBlocked()) { audio.pause(); return }
      debugLogger.info('AUDIO', `play event fired — ${snapAudio()}`)
      isPlaying.value = true
      sessionStartTime.value = Date.now()
      lastPlayState.value = true
      // NOTE: startPlaytimeTracking() and startSleepTimerCountdown() are intentionally
      // called from the 'playing' event, not here. The 'play' event fires even for URLs
      // that fail immediately (missing MP3s), so we defer those to 'playing' which only
      // fires when the browser actually starts decoding audio.
      updateMediaSession()
    }, { signal })

    audio.addEventListener('pause', () => {
      // Skip state updates during song transitions — playSong calls pause() before loading the
      // next track, so this pause is intentional and play() will be called right after
      debugLogger.info('AUDIO', `pause event fired — transitioning=${isTransitioning.value} ${snapAudio()}`)
      if (isTransitioning.value || casting.value) return
      isPlaying.value = false
      stopPlaytimeTracking()
      stopSleepTimerCountdown()
      lastPlayState.value = false
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused'
    }, { signal })

  }
  
  /**
   * Decides the exact next song now and preloads it, so it's already buffered when the
   * current track ends. This is what lets background auto-advance work in an installed
   * PWA: the next track is served from cache instead of a background network fetch (which
   * the PWA blocks). Previously the preloader guessed via a separate random pick that
   * rarely matched the song nextSong() actually chose in shuffle mode.
   */
  /**
   * Ordered list of candidate next-song indices to try, honouring shuffle / sequential /
   * range / repeat. Used to find a next song that actually preloads.
   */
  function nextIndexCandidates(max: number): number[] {
    if (queue.value.length === 0) return []
    const requested = requestedQueue.value[0]
    if (requested) {
      const index = queue.value.findIndex(song => song.id === requested.id)
      if (index >= 0) return [index]
    }
    return queueCandidates(max)
  }

  /** The same, for the songs after any explicit requests. */
  function queueCandidates(max: number): number[] {
    if (shuffle.value) {
      const eligible = queue.value
        .map((song, idx) => ({ song, idx }))
        .filter(({ song }) => isSongInRange(song))
        .map(({ idx }) => idx)
      // Fisher–Yates shuffle, then take up to `max`
      for (let i = eligible.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        const t = eligible[i]; eligible[i] = eligible[j]; eligible[j] = t
      }
      return eligible.slice(0, max)
    }

    if (sequentialOrder.value === 'id-desc') {
      const ordered = queue.value.map((song, index) => ({ song, index }))
        .filter(({ song }) => isSongInRange(song)).sort((a, b) => b.song.id - a.song.id)
      const currentId = currentSong.value?.id ?? Infinity
      const after = ordered.filter(({ song }) => song.id < currentId)
      const candidates = repeat.value === 'all'
        ? [...after, ...ordered.filter(({ song }) => song.id >= currentId)] : after
      return candidates.slice(0, max).map(({ index }) => index)
    }

    const out: number[] = []
    let idx = currentIndex.value + 1
    for (let c = 0; c < queue.value.length && out.length < max; c++, idx++) {
      if (idx >= queue.value.length) {
        if (repeat.value === 'all') idx = 0
        else break
      }
      if (!isSongRangeActive.value || isSongInRange(queue.value[idx])) out.push(idx)
    }
    return out
  }

  /**
   * Decides the next song now and preloads it so it's already buffered when the current
   * track ends — required for background auto-advance in an installed PWA, which blocks
   * background network fetches. Shuffle can try another candidate after a failed download.
   * Sequential mode keeps the next queue entry: a preload failure doesn't prove that
   * streaming playback will fail and must not silently skip a song.
   */
  async function triggerReadAheadCache() {
    if (localAudioBlocked()) return
    const generation = ++readAheadGeneration
    const activeQueue = queue.value
    const activeSong = currentSong.value
    const activeIndex = currentIndex.value
    const shuffleMode = shuffle.value
    const repeatMode = repeat.value
    const rangeMin = songRangeMin.value
    const rangeMax = songRangeMax.value
    const isCurrent = () => generation === readAheadGeneration &&
      queue.value === activeQueue && currentSong.value === activeSong &&
      currentIndex.value === activeIndex && shuffle.value === shuffleMode &&
      repeat.value === repeatMode && songRangeMin.value === rangeMin && songRangeMax.value === rangeMax
    if (queue.value.length === 0 || currentIndex.value < 0) {
      nextUpIndex.value = -1
      return
    }

    const candidates = nextIndexCandidates(shuffleMode ? 8 : 1)
    if (candidates.length === 0) { nextUpIndex.value = -1; return }
    nextUpIndex.value = candidates[0] // tentative until one validates

    for (const idx of candidates) {
      const song = queue.value[idx]
      if (!song) continue
      debugLogger.info('PLAYER', `read-ahead: downloading candidate #${song.id} "${song.title}"…`)
      try {
        await audioCacheService.preloadSong(song)
      } catch (error) {
        console.warn('Error during song preloading:', error)
      }
      // A previous song/mode's download may finish after the new selection is ready.
      if (!isCurrent()) return
      if (audioCacheService.isPlayable(song.id)) {
        nextUpIndex.value = idx
        const cached = audioCacheService.isCached(song.id)
        debugLogger.info('PLAYER', `read-ahead: next #${song.id} "${song.title}" ${cached ? 'cached in memory' : 'too large — will stream'}`)
        return
      }
      if (!shuffleMode) {
        debugLogger.warn('PLAYER', `read-ahead: #${song.id} unavailable in cache — keeping queue order for streaming`)
        return
      }
      debugLogger.warn('PLAYER', `read-ahead: #${song.id} "${song.title}" unavailable in cache — trying another shuffle candidate`)
    }
    debugLogger.warn('PLAYER', 'read-ahead: no playable candidate found')
  }

  function updateMediaSession() {
    if (!localAudioBlocked() && 'mediaSession' in navigator && currentSong.value) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: currentSong.value.title,
        artist: 'Unknown Artist',
        artwork: [
          { src: getPosterUrl(currentSong.value.id), sizes: '600x600', type: 'image/jpeg' },
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }
        ]
      })

      navigator.mediaSession.setActionHandler('play', () => play())
      navigator.mediaSession.setActionHandler('pause', pause)
      navigator.mediaSession.setActionHandler('nexttrack', () => nextSong())
      navigator.mediaSession.setActionHandler('previoustrack', () => previousSong())

      // Tell the OS whether we're actively playing. Stricter Android battery managers
      // use this to decide whether to keep a backgrounded media app alive.
      navigator.mediaSession.playbackState = isPlaying.value ? 'playing' : 'paused'
      updateMediaPositionState()
    }
  }

  /**
   * Reports the current playback position to the OS media session. A continuously
   * updated position is part of what marks the app as a live media player, which helps
   * background playback survive aggressive battery optimization (e.g. newer OneUI).
   */
  function updateMediaPositionState() {
    if (localAudioBlocked() || !('mediaSession' in navigator) || !('setPositionState' in navigator.mediaSession)) return
    const audio = audioElement.value
    if (!audio) return
    const dur = audio.duration
    if (!dur || !isFinite(dur) || dur <= 0) return
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate || 1,
        position: Math.min(Math.max(audio.currentTime, 0), dur)
      })
    } catch {
      // setPositionState throws on inconsistent values mid-transition — safe to ignore
    }
  }

  // ─── Casting (stores/cast.ts drives this) ─────────────────────────────────

  /** What plays next changed: tell the Cast device, or preload the new choice here. */
  function orderChanged() {
    if (castLink.value) castLink.value.send('order', castOrder)
    else void triggerReadAheadCache()
  }

  const castSong = ({ id, title, artist }: Song) => ({ id, title: title.slice(0, 120), artist: (artist || '').slice(0, 80) })

  /** What a Cast device plays after the current song, decided ahead so it can go on without this page. */
  function castOrder(): CastOrder {
    const currentId = currentSong.value?.id
    return {
      upcoming: [
        ...requestedQueue.value.map(song => ({ ...castSong(song), once: true })),
        ...queueCandidates(450).map(index => queue.value[index]).filter(song => song.id !== currentId).map(castSong),
      ],
      shuffle: shuffle.value, repeat: repeat.value, karaoke: karaokeMode.value,
    }
  }

  /** What to send a Cast device so it takes over from here. */
  function castRequest() {
    if (!currentSong.value) return null
    return { song: castSong(currentSong.value), start: currentTime.value, sleep: isSleepTimerActive.value ? sleepTimerRemaining.value : 0, ...castOrder() }
  }

  /** Hand playback to a Cast device and fall silent here. */
  function attachCast(link: CastLink) {
    if (!casting.value) localSound = { volume: volume.value, muted: isMuted.value }
    ++playbackEpoch
    ++readAheadGeneration
    nextUpIndex.value = -1
    isTransitioning.value = false
    lastPlayState.value = false
    bgHiddenAt = 0
    cancelScheduledMicOutputReset()
    if (stallTimeout.value) { clearTimeout(stallTimeout.value); stallTimeout.value = null }
    if (endFallbackTimeout.value) { clearTimeout(endFallbackTimeout.value); endFallbackTimeout.value = null }
    castLink.value = link
    castHasNext.value = castHasPrevious.value = false
    stopPlaytimeTracking()
    stopSleepTimerCountdown()
    audioElement.value?.pause()
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none'
  }

  /** Show what the Cast device does. song is the library's entry for the view's song. */
  function applyCast(view: CastView, song: Song) {
    if (!casting.value) return
    if (currentSong.value?.id !== song.id) {
      currentSong.value = song
      currentIndex.value = queue.value.findIndex(item => item.id === song.id)
    }
    if (requestedQueue.value.some(item => !view.requested.includes(item.id))) {
      requestedQueue.value = requestedQueue.value.filter(item => view.requested.includes(item.id))
    }
    duration.value = view.duration || song.duration || 0
    isPlaying.value = !view.paused
    castHasNext.value = view.hasNext
    castHasPrevious.value = view.hasPrevious
    karaokeMode.value = view.karaoke
    shuffle.value = view.shuffle
    repeat.value = view.repeat
    if (view.volume) { volume.value = view.volume.level; isMuted.value = view.volume.muted }
    sleepTimerRemaining.value = view.sleep
    if (!view.sleep) sleepTimer.value = 0
    else if (!sleepTimer.value) sleepTimer.value = Math.ceil(view.sleep / 60)
    if (view.state === 'playing') { if (!playtimeInterval.value) startPlaytimeTracking() }
    else stopPlaytimeTracking()
  }

  /** Take playback back from the Cast device, at the place it reached. */
  async function detachCast({ resume = false, slept = false } = {}) {
    if (!casting.value) return
    const song = currentSong.value, position = currentTime.value
    castLink.value = null
    isPlaying.value = false
    stopPlaytimeTracking()
    volume.value = localSound.volume
    isMuted.value = localSound.muted
    if (slept) clearSleepTimer()
    const audio = audioElement.value
    if (!audio || !song) return
    audio.volume = volume.value
    audio.muted = isMuted.value || recordingDuck
    endedHandled.value = false
    loadSource(song)
    audio.addEventListener('loadedmetadata', () => {
      if (casting.value || currentSong.value?.id !== song.id) return
      audio.currentTime = position
      currentTime.value = position
    }, { once: true })
    currentTime.value = position
    if (resume) await play()
    void triggerReadAheadCache()
  }

  /** Where playback is right now, on the Cast device or here. */
  function playbackPosition(): number {
    return castLink.value ? castLink.value.position() : audioElement.value?.currentTime ?? currentTime.value
  }

  function formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  function setSleepTimer(minutes: number) {
    sleepTimer.value = minutes
    
    // Clear existing timer
    if (sleepTimerInterval.value) {
      clearInterval(sleepTimerInterval.value)
      sleepTimerInterval.value = null
    }
    
    if (minutes > 0) {
      // Always set remaining time in seconds when user selects a timer
      sleepTimerRemaining.value = minutes * 60
      
      // Only start countdown if music is currently playing (a Cast device's server counts itself)
      if (isPlaying.value && !casting.value) {
        startSleepTimerCountdown()
      }
      
      console.log(`Sleep timer set for ${minutes} minutes`)
    } else {
      sleepTimerRemaining.value = 0
    }
    
    castLink.value?.send('sleep', { sleep: sleepTimerRemaining.value })
    // Save the setting and remaining time
    saveSleepTimer()
  }

  function startSleepTimerCountdown() {
    if (sleepTimer.value > 0 && sleepTimerRemaining.value > 0) {
      sleepTimerInterval.value = window.setInterval(() => {
        sleepTimerRemaining.value--
        
        // Save every 10 seconds to persist remaining time
        if (sleepTimerRemaining.value % 10 === 0) {
          saveSleepTimer()
        }
        
        if (sleepTimerRemaining.value <= 0) {
          // Time's up, pause playback
          pause()
          clearSleepTimer()
          console.log('Sleep timer expired, playback paused')
        }
      }, 1000)
    }
  }

  function stopSleepTimerCountdown() {
    if (sleepTimerInterval.value) {
      clearInterval(sleepTimerInterval.value)
      sleepTimerInterval.value = null
      // Save the current state when stopping
      saveSleepTimer()
    }
  }

  function clearSleepTimer() {
    if (sleepTimerInterval.value) {
      clearInterval(sleepTimerInterval.value)
      sleepTimerInterval.value = null
    }
    sleepTimer.value = 0
    sleepTimerRemaining.value = 0
    saveSleepTimer()
    console.log('Sleep timer cleared')
  }

  function toggleSleepTimer() {
    // Cycle through timer options: 0 -> 30 -> 60 -> 90 -> 120 -> 0
    const options = [0, 30, 60, 90, 120]
    const currentIndex = options.indexOf(sleepTimer.value)
    const nextIndex = (currentIndex + 1) % options.length
    setSleepTimer(options[nextIndex])
  }

  function startPlaytimeTracking() {
    // Clear any existing interval
    if (playtimeInterval.value) {
      clearInterval(playtimeInterval.value)
    }
    
    // Start new interval to increment playtime every second
    playtimeInterval.value = window.setInterval(() => {
      totalPlaytime.value += 1
      sessionPlaytime.value += 1

      // Save to localStorage every 10 seconds to avoid too many writes
      if (totalPlaytime.value % 10 === 0) {
        saveTotalPlaytime()
      }
    }, 1000)
  }

  function stopPlaytimeTracking() {
    if (playtimeInterval.value) {
      clearInterval(playtimeInterval.value)
      playtimeInterval.value = null
      // Save current state when stopping
      saveTotalPlaytime()
    }
  }

  function updateTotalPlaytime() {
    // This function is kept for compatibility but now just saves
    saveTotalPlaytime()
  }

  function loadTotalPlaytime() {
    const saved = localStorage.getItem('music-player-total-playtime')
    if (saved) {
      totalPlaytime.value = parseInt(saved, 10) || 0
    }
  }

  function saveTotalPlaytime() {
    localStorage.setItem('music-player-total-playtime', totalPlaytime.value.toString())
  }

  function resetTotalPlaytime() {
    totalPlaytime.value = 0
    saveTotalPlaytime()
  }

  function loadSleepTimer() {
    const savedTimer = localStorage.getItem('music-player-sleep-timer')
    const savedRemaining = localStorage.getItem('music-player-sleep-timer-remaining')
    const savedTimestamp = localStorage.getItem('music-player-sleep-timer-timestamp')
    
    if (savedTimer) {
      const minutes = parseInt(savedTimer, 10) || 0
      if (minutes > 0) {
        sleepTimer.value = minutes
        
        // If there was remaining time saved, calculate how much time has passed
        if (savedRemaining && savedTimestamp) {
          const remaining = parseInt(savedRemaining, 10) || 0
          const timestamp = parseInt(savedTimestamp, 10) || 0
          const now = Date.now()
          const timePassed = Math.floor((now - timestamp) / 1000)
          
          // Calculate current remaining time
          const currentRemaining = Math.max(0, remaining - timePassed)
          
          if (currentRemaining > 0) {
            sleepTimerRemaining.value = currentRemaining
            console.log(`Sleep timer restored: ${Math.floor(currentRemaining / 60)}:${(currentRemaining % 60).toString().padStart(2, '0')} remaining`)
          } else {
            // Timer would have expired, clear it
            clearSleepTimer()
          }
        } else {
          // No active timer, but user had this setting - restore with full time
          sleepTimerRemaining.value = minutes * 60
          console.log(`Sleep timer setting restored: ${minutes} minutes (${sleepTimerRemaining.value} seconds)`)
        }
      }
    } else {
      // First time user - set default 60 minutes sleep timer
      sleepTimer.value = 60
      sleepTimerRemaining.value = 60 * 60 // 60 minutes in seconds
      saveSleepTimer()
      console.log('Default sleep timer set: 60 minutes')
    }
  }

  function setSongRange(min: number, max: number) {
    songRangeMin.value = min
    songRangeMax.value = max
    saveSongRange()
    if (currentSong.value) orderChanged()
    console.log(`Song range set: ${min} - ${max}`)
  }

  function clearSongRange() {
    songRangeMin.value = 0
    songRangeMax.value = 0
    saveSongRange()
    if (currentSong.value) orderChanged()
    console.log('Song range cleared')
  }

  function loadSongRange() {
    const saved = localStorage.getItem('music-player-song-range')
    if (saved) {
      try {
        const { min, max } = JSON.parse(saved)
        if (Number.isSafeInteger(min) && Number.isSafeInteger(max) && min > 0 && max >= min) {
          songRangeMin.value = min; songRangeMax.value = max
        } else {
          songRangeMin.value = 0; songRangeMax.value = 0
          saveSongRange()
        }
      } catch {
        songRangeMin.value = 0
        songRangeMax.value = 0
      }
    }
  }

  function saveSongRange() {
    if (songRangeMin.value > 0 && songRangeMax.value > 0) {
      localStorage.setItem('music-player-song-range', JSON.stringify({
        min: songRangeMin.value,
        max: songRangeMax.value
      }))
    } else {
      localStorage.removeItem('music-player-song-range')
    }
  }

  function saveSleepTimer() {
    localStorage.setItem('music-player-sleep-timer', sleepTimer.value.toString())
    
    if (sleepTimer.value > 0 && sleepTimerRemaining.value > 0) {
      // Save the remaining time and current timestamp
      localStorage.setItem('music-player-sleep-timer-remaining', sleepTimerRemaining.value.toString())
      localStorage.setItem('music-player-sleep-timer-timestamp', Date.now().toString())
    } else {
      // Clear the remaining time data
      localStorage.removeItem('music-player-sleep-timer-remaining')
      localStorage.removeItem('music-player-sleep-timer-timestamp')
    }
  }

  /** Dismiss the background-freeze hint and remember not to show it again. */
  function dismissBackgroundFreezeHint() {
    backgroundFreezeDetected.value = false
    localStorage.setItem(FREEZE_HINT_DISMISSED_KEY, '1')
  }

  return {
    // State
    currentSong,
    isPlaying,
    partyAudioOwned,
    casting,
    volume,
    isMuted,
    currentTime,
    duration,
    shuffle,
    repeat,
    queue,
    requestedQueue,
    currentIndex,
    playHistory,
    sleepTimer,
    sleepTimerRemaining,
    totalPlaytime,
    sessionPlaytime,
    audioElement,
    songRangeMin,
    songRangeMax,
    isOnline,
    networkRetryAttempts,
    backgroundFreezeDetected,
    dismissBackgroundFreezeHint,
    karaokeMode,

    // Getters
    progress,
    karaokeAvailable,
    formattedCurrentTime,
    formattedDuration,
    canPlayNext,
    canPlayPrevious,
    isSleepTimerActive,
    formattedSleepTimer,
    formattedTotalPlaytime,
    formattedSessionPlaytime,
    isSongRangeActive,
    
    // Debug-exposed internals
    endedHandled,
    isTransitioning,
    lastPlayState,

    // Actions
    initializeAudio,
    setPartyAudioOwnership,
    castRequest,
    attachCast,
    applyCast,
    detachCast,
    playbackPosition,
    playSong,
    play,
    pause,
    stopPlayback,
    enqueueSong,
    enqueueSongs,
    removeQueuedSong,
    togglePlay,
    nextSong,
    previousSong,
    seek,
    toggleKaraoke,
    setKaraokeMode,
    setVolume,
    toggleMute,
    setRecordingDuck,
    toggleShuffle,
    setPlaybackOrder,
    toggleRepeat,
    setSleepTimer,
    clearSleepTimer,
    toggleSleepTimer,
    resetTotalPlaytime,
    stopPlaytimeTracking,
    triggerReadAheadCache,
    setSongRange,
    clearSongRange
  }
})
