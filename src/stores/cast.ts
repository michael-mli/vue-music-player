// Casting, in two ways. Remote cast (admins): the server plays on a Cast device at home and this page
// is its remote, from any browser on any network. Chrome's own Cast (everyone, in Chrome): a device
// on the network this browser is on. The player store sends its controls here while attached.
import { computed, ref, shallowRef, watch } from 'vue'
import { defineStore } from 'pinia'
import config, { getInstrumentalUrl, getMusicUrl, getPosterUrl } from '@/config'
import { castService } from '@/services/castService'
import { createChromeCast } from '@/services/chromeCast'
import { karaokeService } from '@/services/karaokeService'
import { createTvLyrics } from '@/services/tvLyrics'
import { useAuthStore } from '@/stores/auth'
import { usePlayerStore } from '@/stores/player'
import { useSongsStore } from '@/stores/songs'
import { createCastQueue } from '@/utils/castQueue'
import type { CastDevice, CastLink, CastView, Song } from '@/types'

const DEVICE_KEY = 'music-cast-device' // survives a reload: the music plays on without this page
/** Stands for whichever device the user picks in Chrome's list. */
const CHROME: CastDevice = { id: 'chrome', name: '', model: '', video: false, playing: null }
const LIVE = ['loading', 'playing', 'paused', 'buffering']
const isLive = (view: CastView) => LIVE.includes(view.state)

export const useCastStore = defineStore('cast', () => {
  const player = usePlayerStore(), auth = useAuthStore(), songs = useSongsStore()
  const devices = ref<CastDevice[]>([])
  const searching = ref(false)
  const searched = ref(false)
  /** The device this page controls. */
  const device = shallowRef<{ id: string; name: string } | null>(null)
  const connecting = ref('') // id of the device being started
  const view = shallowRef<CastView | null>(null)
  const notice = ref<{ key: string; name: string } | null>(null)
  const remote = computed(() => auth.isAdmin)
  const chromeReady = ref(false) // this browser can cast by itself
  const available = computed(() => remote.value || chromeReady.value)

  let anchor = { time: 0, at: 0, running: false } // the device's position, and when it was there
  let pollTimer: number | undefined, clockTimer: number | undefined, noticeTimer: number | undefined
  let polling = false

  const mediaUrl = (path: string) => new URL(path, config.castMediaBaseUrl || window.location.origin).href
  const tvLyrics = createTvLyrics(mediaUrl)
  const chromeCast = createChromeCast({
    describe: ({ id }, karaoke, screen) => {
      const instrumental = karaoke && karaokeService.isAvailable(id)
      const video = screen ? tvLyrics.video(id, instrumental) : null
      return {
        url: video?.url || mediaUrl(instrumental ? getInstrumentalUrl(id) : getMusicUrl(`link.${id}.mp3`)),
        video: video?.step, poster: mediaUrl(getPosterUrl(id)),
      }
    },
    changed: () => { if (device.value?.id === CHROME.id) void poll() },
    started: () => { void castTo(CHROME) },
  })
  const serviceOf = ({ id }: { id: string }) => id === CHROME.id ? chromeCast : castService

  function tell(key: string, name = device.value?.name || '') {
    notice.value = { key, name }
    window.clearTimeout(noticeTimer)
    noticeTimer = window.setTimeout(() => { notice.value = null }, 8000)
  }

  // ─── Following the device ───────────────────────────────────────────────

  function position() {
    const time = anchor.time + (anchor.running ? (performance.now() - anchor.at) / 1000 : 0)
    return view.value?.duration ? Math.min(time, view.value.duration) : time
  }

  function librarySong({ id, title }: CastView['song']): Song {
    return songs.songs.find(song => song.id === id) || { id, title, filename: `link.${id}.mp3`, isFavorite: false }
  }

  /** sentAt: when the page asked; the answer describes a moment about halfway since. */
  function apply(next: CastView, sentAt: number) {
    const now = performance.now(), at = now - (now - sentAt) / 2
    const running = next.state === 'playing'
    const expected = anchor.time + (anchor.running ? (at - anchor.at) / 1000 : 0)
    // Answers wobble with the network; small corrections would only make the lyrics jitter.
    const steady = running && anchor.running && view.value?.song.id === next.song.id && Math.abs(expected - next.time) < 0.3
    view.value = next
    if (!steady) anchor = { time: next.time, at, running }
    player.applyCast(next, librarySong(next.song))
    player.currentTime = position()
  }

  function settle(next: CastView | null, sentAt: number) {
    if (!device.value) return
    if (next && isLive(next)) return apply(next, sentAt)
    const key = next?.state === 'failed' ? 'failed' : ({ sleep: 'slept', finished: 'finished', moved: 'moved' } as Record<string, string>)[next?.reason || ''] || 'ended'
    if (next?.reason !== 'stopped') tell(key)
    // After its last song a cast is over, not at that song's last second.
    leave({ slept: next?.reason === 'sleep', ...(key === 'finished' ? { at: 0 } : {}) })
  }

  function schedule(delay?: number) {
    window.clearTimeout(pollTimer)
    if (!device.value || document.hidden) return
    const busy = view.value?.state !== 'playing' && view.value?.state !== 'paused'
    const ending = !!view.value?.duration && view.value.state === 'playing' && view.value.duration - position() < 3
    pollTimer = window.setTimeout(() => { void poll() }, delay ?? (busy || ending ? 700 : 2000))
  }

  async function poll() {
    const current = device.value
    if (!current || polling) return
    if (queue.busy()) return schedule(500)
    polling = true
    const sentAt = performance.now(), revision = queue.revision()
    try {
      const { data } = await serviceOf(current).view(current.id)
      // A command sent meanwhile makes this answer old news.
      if (device.value === current && !queue.busy() && queue.revision() === revision) settle(data, sentAt)
    } catch (error) {
      if (device.value === current && refused(error)) leave()
    } finally {
      polling = false
      schedule(device.value === current ? undefined : 0)
    }
  }

  const refused = (error: unknown) => [401, 403].includes((error as { response?: { status?: number } }).response?.status || 0)
  const codeOf = (error: unknown) => {
    const { response, code } = error as { response?: { data?: { code?: string } }; code?: string }
    return response?.data?.code ?? code
  }

  const queue = createCastQueue(async (action, body) => {
    const current = device.value
    if (!current) return
    const sentAt = performance.now()
    try {
      const { data } = await serviceOf(current).send(current.id, action, body)
      if (device.value === current && !queue.waiting()) settle(data, sentAt)
    } catch (error) {
      if (device.value !== current) return
      if (refused(error)) return leave()
      // not_playing: the cast ended; the next look says how. Anything else gets the same look, which
      // puts the controls back to what the device really does.
      if (!['not_playing', 'no_next', 'no_previous'].includes(codeOf(error) || '')) tell('commandFailed')
    }
    schedule(queue.waiting() ? undefined : 300)
  })

  const link: CastLink = {
    send(action, body) {
      if (action === 'seek' || action === 'play') {
        anchor = { time: action === 'seek' ? (body as { time: number }).time : 0, at: performance.now(), running: false }
      } else if (action === 'pause') anchor = { time: position(), at: performance.now(), running: false }
      queue.push(action, body)
    },
    position,
  }

  // ─── Attaching and leaving ──────────────────────────────────────────────

  function attach(target: { id: string; name: string }) {
    device.value = { id: target.id, name: target.name }
    view.value = null
    anchor = { time: player.currentTime, at: performance.now(), running: false }
    player.attachCast(link)
    window.clearInterval(clockTimer)
    clockTimer = window.setInterval(() => { if (anchor.running && !document.hidden) player.currentTime = position() }, 200)
    localStorage.setItem(DEVICE_KEY, target.id)
  }

  /** Stop controlling the device and take the song back here. Says nothing to the device. */
  function leave({ at, ...options }: { resume?: boolean; slept?: boolean; at?: number } = {}) {
    window.clearTimeout(pollTimer); window.clearInterval(clockTimer)
    if (device.value && view.value) player.currentTime = at ?? position()
    queue.clear()
    if (device.value?.id === CHROME.id) chromeCast.release()
    device.value = null
    view.value = null
    localStorage.removeItem(DEVICE_KEY)
    return player.detachCast(options)
  }

  async function loadDevices(refresh = false) {
    if (!remote.value) return
    searching.value = true
    try {
      devices.value = (await castService.devices(refresh)).data
      searched.value = true
    } catch { tell('searchFailed', '') }
    finally { searching.value = false }
  }

  /** Play on a device from where the page is, or become the remote of a cast already on it. */
  async function castTo(target: CastDevice) {
    if (connecting.value || target.id === device.value?.id) return
    notice.value = null
    const wasPlaying = player.isPlaying
    // Chrome may pick the very device the server plays on, so the server lets go of it first.
    if (device.value && target.id === CHROME.id) await stop({ resume: true })
    const before = device.value
    connecting.value = target.id
    try {
      if (target.id === CHROME.id) {
        const videos = tvLyrics.load()
        target = { ...target, ...await chromeCast.connect() }
        await videos
      }
      if (target.playing && isLive(target.playing)) {
        if (before) await serviceOf(before).send(before.id, 'stop').catch(() => {})
        return join(target, target.playing)
      }
      if (before) player.currentTime = position()
      const request = player.castRequest()
      if (!request) return
      if (before) { await serviceOf(before).send(before.id, 'stop').catch(() => {}); queue.clear() }
      attach(target)
      const sentAt = performance.now()
      const { data } = await serviceOf(target).send(target.id, 'play', request)
      if (device.value?.id === target.id) { settle(data, sentAt); schedule() }
    } catch (error) {
      const code = codeOf(error)
      if (code === 'cancel') return // closed Chrome's list without picking
      if (code === 'no_session') return tell('chromeFailed', '')
      if (device.value?.id !== target.id) return
      tell(code === 'unreachable' ? 'unreachable' : 'startFailed')
      if (target.id === CHROME.id) void chromeCast.send(target.id, 'stop')
      connecting.value = ''
      await leave({ resume: wasPlaying })
    } finally { connecting.value = '' }
  }

  function join(target: { id: string; name: string }, playing: CastView) {
    // The order it plays is the server's; changing it from here works on the library.
    if (!player.queue.length) player.queue = [...songs.songs]
    attach(target)
    apply(playing, performance.now())
    schedule()
  }

  /** Bring the music back to this device (resume), or just stop it. */
  async function stop({ resume = false } = {}) {
    const current = device.value
    if (!current) return
    const playing = player.isPlaying
    void serviceOf(current).send(current.id, 'stop').catch(() => { tell('commandFailed', current.name) })
    await leave({ resume: resume && playing })
  }

  /** Find out whether this browser can cast by itself. */
  async function prepare() { chromeReady.value = await chromeCast.load() }

  /** After a reload: control the device again if it still plays. Returns whether it does. */
  async function restore() {
    const id = localStorage.getItem(DEVICE_KEY)
    if (!id || device.value) return false
    if (id === CHROME.id) {
      const [found] = await Promise.all([chromeCast.resume(), tvLyrics.load()])
      if (found?.playing) join({ id, name: found.name }, found.playing)
      else localStorage.removeItem(DEVICE_KEY)
      return !!found?.playing
    }
    if (!remote.value) return false
    await loadDevices()
    const target = devices.value.find(item => item.id === id)
    if (!target?.playing || !isLive(target.playing)) { localStorage.removeItem(DEVICE_KEY); return false }
    join(target, target.playing)
    return true
  }

  document.addEventListener('visibilitychange', () => { if (device.value && !document.hidden) void poll() })
  // Signed out: the controls no longer work, so stop showing them. The music at home goes on.
  watch(remote, allowed => { if (!allowed && device.value && device.value.id !== CHROME.id) void leave() })

  return { available, remote, chromeReady, chrome: CHROME, prepare, devices, searching, searched, device, connecting, view, notice, loadDevices, castTo, stop, restore }
})
