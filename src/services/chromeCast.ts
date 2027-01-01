// Chrome's own Cast: this browser is the sender, for devices on the network it is on. The device
// gets a queue, so it plays on while this page sleeps or is closed, and a reopened page finds it.
// Speaks the same commands and views as the server's remote cast (castService).
import type { CastAction, CastOrder, CastSong, CastView } from '@/types'

const SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1'
const AHEAD = 30 // songs the device holds after the current one
const BEHIND = 10 // and before it, for "previous"
const SONG_SECONDS = 240 // about
const PLAN_KEY = 'music-chrome-cast' // also the name of the lock one tab holds

type Done = () => void
type Fail = (error: unknown) => void
interface SdkItem { itemId: number | null; media?: SdkInfo }
interface SdkInfo { contentId: string; duration?: number | null; metadata: object | null; streamType: string }
interface SdkMedia {
  mediaSessionId: number; currentItemId: number | null; playerState: string; idleReason: string | null; repeatMode: string; media: SdkInfo | null
  getEstimatedTime(): number
  play(request: null, done: Done, fail: Fail): void
  pause(request: null, done: Done, fail: Fail): void
  seek(request: object, done: Done, fail: Fail): void
  queueNext(done: Done, fail: Fail): void
  queuePrev(done: Done, fail: Fail): void
  queueInsertItems(request: object, done: Done, fail: Fail): void
  queueRemoveItems(request: object, done: Done, fail: Fail): void
  queueSetRepeatMode(mode: string, done: Done, fail: Fail): void
}
interface SdkSession {
  getSessionId(): string
  getCastDevice(): { friendlyName: string; capabilities?: string[] }
  getSessionObj(): { receiver?: { volume?: { controlType?: string } | null } }
  getMediaSession(): SdkMedia | null
  loadMedia(request: object): Promise<unknown>
  getVolume(): number
  isMute(): boolean
  setVolume(level: number): Promise<unknown>
  setMute(muted: boolean): Promise<unknown>
  endSession(stop: boolean): void
}
interface SdkContext {
  setOptions(options: object): void
  getCurrentSession(): SdkSession | null
  requestSession(): Promise<unknown>
  addEventListener(type: string, listener: (event: { sessionState: string }) => void): void
}
/* eslint-disable @typescript-eslint/no-explicit-any */
type Sdk = { cast: { framework: any }; chrome: { cast: any }; __onGCastApiAvailable?: (available: boolean) => void }
const sdk = () => window as unknown as Sdk

/** What the device plays. It tells pages only about the songs next to the current one, so this is kept here. */
interface Plan extends Omit<CastOrder, 'upcoming'> {
  session: string
  held: { id: number; url: string; song: CastSong }[] // in the device's queue, in order
  at: number // the current one in held
  nextId: number // the device numbers its entries as they come
  rest: CastSong[] // still to be sent
  cycle: CastSong[] // what to start over with
  sleep: number
  savedAt: number
}
interface PlayRequest extends CastOrder { song: CastSong; start: number; sleep?: number; autoplay?: boolean }
export interface ChromeCastTarget { name: string; playing: CastView | null }

export class ChromeCastError extends Error {
  code: string
  constructor(code: string) { super(code); this.code = code }
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** The device never answers some requests, such as one about an entry it does not have. */
function limited<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ChromeCastError('no_answer')), ms) })])
    .finally(() => clearTimeout(timer))
}

export function createChromeCast({ describe, changed, started, replyTime = 5000, loadTime = 20000, tickTime = 1000 }: {
  /** For a device with a screen it may be a video, which shows the lyrics. video is then the seconds
   * between the places it can start from. */
  describe: (song: CastSong, karaoke: boolean, screen: boolean) => { url: string; video?: number; poster: string }
  /** Something the page shows may have changed. */
  changed: () => void
  /** Casting was started from Chrome's own menu. */
  started: () => void
  replyTime?: number; loadTime?: number; tickTime?: number
}) {
  let context: SdkContext | null = null, loaded: Promise<boolean> | null = null
  let plan: Plan | null = null
  let outcome: CastView | null = null // how the last cast ended
  let loading: { song: CastSong; start: number; autoplay: boolean } | null = null
  let last: SdkMedia | null = null, goneSince = 0, shown = ''
  let requesting = false, letGo: Done | null = null
  let timer: ReturnType<typeof setInterval> | undefined, tickedAt = 0
  let chain: Promise<unknown> = Promise.resolve()

  const session = () => context?.getCurrentSession() || null
  const media = () => session()?.getMediaSession() || null
  const call = (run: (done: Done, fail: Fail) => void) => limited(new Promise<void>(run), replyTime)
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work)
    chain = result.catch(() => {})
    return result
  }
  async function until(ready: () => unknown, ms: number) {
    for (const end = Date.now() + ms; !ready(); await pause(50)) if (Date.now() > end) return false
    return true
  }

  // ─── Chrome ─────────────────────────────────────────────────────────────

  /** Whether this browser can cast. Loads Google's script, in Chrome and its relatives only. */
  function load(): Promise<boolean> {
    return loaded ??= new Promise<boolean>(resolve => {
      if (!/Chrome\//.test(navigator.userAgent)) return resolve(false)
      sdk().__onGCastApiAvailable = available => {
        if (!available) return resolve(false)
        const { framework } = sdk().cast, api = sdk().chrome.cast
        context = framework.CastContext.getInstance() as SdkContext
        context.setOptions({ receiverApplicationId: api.media.DEFAULT_MEDIA_RECEIVER_APP_ID, autoJoinPolicy: api.AutoJoinPolicy.ORIGIN_SCOPED })
        context.addEventListener(framework.CastContextEventType.SESSION_STATE_CHANGED, ({ sessionState }) => {
          if (sessionState === 'SESSION_ENDED') conclude('ended')
          else if (sessionState === 'SESSION_STARTED' && !requesting) started()
        })
        const controller = new framework.RemotePlayerController(new framework.RemotePlayer())
        controller.addEventListener(framework.RemotePlayerEventType.ANY_CHANGE, look)
        resolve(true)
      }
      const script = document.createElement('script')
      script.src = SDK_URL
      script.onerror = () => resolve(false)
      document.head.append(script)
    })
  }

  /** One tab at a time follows the device and refills its queue. */
  function claim(steal: boolean): Promise<boolean> {
    if (letGo || !navigator.locks) return Promise.resolve(true)
    return new Promise(resolve => {
      navigator.locks.request(PLAN_KEY, steal ? { steal: true } : { ifAvailable: true }, lock => {
        resolve(!!lock)
        return lock ? new Promise<void>(done => { letGo = done }) : undefined
      }).catch(() => { letGo = null; if (plan) conclude('moved') })
    })
  }

  function save() {
    if (plan) localStorage.setItem(PLAN_KEY, JSON.stringify({ ...plan, savedAt: Date.now() }))
  }

  /** Take up what an earlier page of this browser, or another tab, left playing. */
  function adopt() {
    const current = session(), playing = media()
    let saved: Plan | null = null
    try { saved = JSON.parse(localStorage.getItem(PLAN_KEY) || 'null') } catch { /* none */ }
    if (plan || !current || !playing || saved?.session !== current.getSessionId()) return
    plan = saved
    if (locate(playing) < 0) { plan = null; return }
    if (plan.sleep) plan.sleep = Math.max(1, plan.sleep - (Date.now() - plan.savedAt) / 1000)
    follow()
  }

  function target(): ChromeCastTarget {
    return { name: session()?.getCastDevice()?.friendlyName || 'Chromecast', playing: plan ? view() : null }
  }

  /** Let the user pick a device. Needs a click. */
  async function connect(): Promise<ChromeCastTarget> {
    if (!session()) {
      requesting = true
      try { await context?.requestSession() } catch (error) {
        throw new ChromeCastError(error === 'cancel' || (error as { code?: string })?.code === 'cancel' ? 'cancel' : 'no_session')
      } finally { requesting = false }
    }
    if (!session()) throw new ChromeCastError('no_session')
    await claim(true)
    outcome = null
    adopt()
    return target()
  }

  /** After a reload: what this browser's cast still plays, if anything. */
  async function resume(): Promise<ChromeCastTarget | null> {
    if (!localStorage.getItem(PLAN_KEY) || !await limited(load(), 8000).catch(() => false)) return null
    if (!await until(() => media()?.media, 6000) || !await claim(false)) return null
    adopt()
    if (plan) return target()
    release()
    return null
  }

  function release() {
    clearInterval(timer)
    plan = loading = last = null
    letGo?.()
    letGo = null
  }

  // ─── Following the device ───────────────────────────────────────────────

  function follow() {
    clearInterval(timer)
    tickedAt = Date.now()
    timer = setInterval(tick, tickTime)
    goneSince = 0
    look()
  }

  /** Which entry plays, or -1 when it is not ours. */
  function locate(playing: SdkMedia): number {
    if (!plan) return -1
    const { held, at } = plan
    const index = held.findIndex(entry => entry.id === playing.currentItemId)
    if (index >= 0 || playing.currentItemId === null) return index >= 0 ? index : at
    // Numbered differently than expected: go by the song, and correct the rest.
    const byUrl = held.findIndex((entry, i) => i >= at && entry.url === playing.media?.contentId)
    if (byUrl < 0) return -1
    const shift = playing.currentItemId - held[byUrl].id
    for (const entry of held) entry.id += shift
    plan.nextId += shift
    return byUrl
  }

  function look() {
    if (!plan || loading || !session()) return
    const playing = media()
    if (!playing) {
      goneSince ||= Date.now()
      if (Date.now() - goneSince >= tickTime) end(last?.idleReason === 'FINISHED' ? 'finished' : last?.idleReason === 'ERROR' ? 'failed' : 'ended')
      return
    }
    goneSince = 0
    last = playing
    const at = locate(playing)
    if (at < 0) return conclude('ended') // someone else's music now; leave it alone
    if (at !== plan.at) {
      plan.at = at
      save()
      void serial(refill).catch(() => {})
    }
    const now = [at, playing.playerState, playing.media?.duration, session()?.getVolume(), session()?.isMute()].join()
    if (now !== shown) { shown = now; changed() }
  }

  function tick() {
    const now = Date.now(), elapsed = (now - tickedAt) / 1000
    tickedAt = now
    if (plan?.sleep && media()?.playerState === 'PLAYING') {
      plan.sleep = Math.max(0, plan.sleep - elapsed)
      if (!plan.sleep) return end('sleep')
      if (Math.floor(plan.sleep / 10) !== Math.floor((plan.sleep + elapsed) / 10)) save()
    }
    look()
  }

  /** The cast is over for this page; the device is left as it is. */
  function conclude(reason: string) {
    if (!plan) return
    outcome = { ...view()!, state: reason === 'failed' ? 'failed' : 'ended', reason }
    release()
    changed()
  }
  function end(reason: string) {
    const current = session()
    conclude(reason)
    current?.endSession(true)
  }

  // ─── The device's queue ─────────────────────────────────────────────────

  const loops = () => !!plan && (plan.shuffle || plan.repeat === 'all')
  /** With a sleep timer the queue ends about when it does, should this page be closed by then. */
  const wanted = () => plan?.sleep ? Math.min(AHEAD, Math.ceil(plan.sleep / SONG_SECONDS) + 1) : AHEAD

  function take(count: number): CastSong[] {
    const songs: CastSong[] = []
    while (plan && songs.length < count) {
      if (!plan.rest.length && loops()) plan.rest = plan.cycle.slice()
      if (!plan.rest.length) break
      songs.push(...plan.rest.splice(0, count - songs.length))
    }
    return songs
  }

  const source = (song: CastSong) => describe(song, plan!.karaoke, !!session()?.getCastDevice()?.capabilities?.includes('video_out'))

  /** In a video, start just after a key frame, or the device takes seconds to get there. */
  function startingPoint(song: CastSong, time: number) {
    const { video: step } = source(song), at = step ? Math.floor(time / step) * step : time
    return step && at ? at + 0.1 : at
  }

  function item(song: CastSong) {
    const api = sdk().chrome.cast, { url, video, poster } = source(song)
    const info = new api.media.MediaInfo(url, video ? 'video/mp4' : 'audio/mpeg')
    info.streamType = api.media.StreamType.BUFFERED
    info.metadata = video ? new api.media.GenericMediaMetadata() : new api.media.MusicTrackMediaMetadata()
    info.metadata.title = song.title
    if (song.artist) info.metadata[video ? 'subtitle' : 'artist'] = song.artist
    info.metadata.images = [new api.Image(poster)]
    const entry = new api.media.QueueItem(info)
    entry.autoplay = true
    return { url, entry, song }
  }

  const repeatMode = () => plan!.repeat === 'one' && !plan!.held[plan!.at + 1]?.song.once ? 'REPEAT_SINGLE' : 'REPEAT_OFF'

  function setOrder({ upcoming, shuffle, repeat, karaoke }: CastOrder, song: CastSong) {
    Object.assign(plan!, { rest: upcoming.slice(), cycle: [song, ...upcoming].filter(({ once }) => !once), shuffle, repeat, karaoke })
  }

  async function insert(songs: CastSong[]) {
    if (!songs.length || !plan) return
    const added = songs.map(item)
    try {
      await call((done, fail) => media()!.queueInsertItems(new (sdk().chrome.cast.media.QueueInsertItemsRequest)(added.map(({ entry }) => entry)), done, fail))
    } catch (error) { plan?.rest.unshift(...songs); throw error }
    plan?.held.push(...added.map(({ url, song }) => ({ id: plan!.nextId++, url, song })))
  }

  async function applyRepeat() {
    const playing = media()
    if (plan && playing && playing.repeatMode !== repeatMode()) await call((done, fail) => playing.queueSetRepeatMode(repeatMode(), done, fail))
  }

  async function refill() {
    if (!plan || !media()) return
    const old = plan.at - BEHIND
    if (old > 0) { plan.held.splice(0, old); plan.at -= old }
    const ahead = plan.held.length - 1 - plan.at
    if (ahead < wanted() / 2) await insert(take(wanted() - ahead))
    await applyRepeat()
    save()
  }

  /** Start the queue on a song, with the songs before it still there to go back to. */
  async function start(history: CastSong[], song: CastSong, { time = 0, autoplay = true }) {
    const current = session()
    if (!plan || !current) throw new ChromeCastError('not_playing')
    const api = sdk().chrome.cast.media
    const before = media()?.mediaSessionId
    const past = history.slice(-BEHIND), at = past.length
    const entries = [...past, song, ...take(wanted())].map(item)
    plan.held = entries.map(({ url, song }, index) => ({ id: index, url, song }))
    plan.at = at
    time = startingPoint(song, time)
    loading = { song, start: time, autoplay }
    changed()
    try {
      const request = new api.LoadRequest(entries[at].entry.media)
      request.autoplay = autoplay
      request.currentTime = time
      request.queueData = new api.QueueData(undefined, undefined, undefined, repeatMode(), entries.map(({ entry }) => entry), at, time)
      await limited(current.loadMedia(request), loadTime)
      const arrived = () => { const now = media(); return now && now.mediaSessionId !== before && now.currentItemId !== null && now.media }
      if (!await until(arrived, replyTime * 2) || !plan) throw new ChromeCastError('no_answer')
      const first = media()!.currentItemId! - at
      plan.held.forEach((entry, index) => { entry.id = first + index })
      plan.nextId = first + plan.held.length
    } finally { loading = null }
    plan.session = current.getSessionId()
    save()
    follow()
  }

  const past = () => plan!.held.slice(0, plan!.at).map(({ song }) => song)
  const future = () => [...plan!.held.slice(plan!.at + 1).map(({ song }) => song), ...plan!.rest]

  /** Play the current song on, from a fresh queue. */
  function again() {
    const playing = media(), song = plan!.held[plan!.at].song
    plan!.rest = future()
    return start(past(), song, { time: playing?.getEstimatedTime() || 0, autoplay: playing?.playerState !== 'PAUSED' })
  }

  /** Replace what follows the current song, which plays on. */
  async function requeue() {
    const later = plan!.held.slice(plan!.at + 1).map(({ id }) => id)
    try {
      if (later.length) await call((done, fail) => media()!.queueRemoveItems(new (sdk().chrome.cast.media.QueueRemoveItemsRequest)(later), done, fail))
      plan!.held.length = plan!.at + 1
      await insert(take(wanted()))
      await applyRepeat()
      save()
    } catch {
      if (plan && media()) { plan.held.length = plan.at + 1; await again() }
    }
  }

  // ─── Commands ───────────────────────────────────────────────────────────

  async function play({ song, start: time, autoplay = true, sleep, ...order }: PlayRequest) {
    const current = session()
    if (!current) throw new ChromeCastError('not_playing')
    const played = plan?.held.slice(0, plan.at + 1).map(entry => entry.song) || []
    if (played.at(-1)?.id === song.id) played.pop()
    outcome = null
    plan = {
      session: current.getSessionId(), held: [], at: 0, nextId: 0, rest: [], cycle: [], savedAt: 0,
      sleep: sleep ?? plan?.sleep ?? 0, shuffle: false, repeat: 'none', karaoke: false,
    }
    setOrder(order, song)
    await start(played, song, { time, autoplay })
  }

  async function command(action: CastAction, body: Record<string, unknown>) {
    if (action === 'play') return play(body as unknown as PlayRequest)
    if (action === 'stop') return end('stopped')
    const playing = media()
    if (!plan || !playing) throw new ChromeCastError('not_playing')
    const { at } = plan, song = plan.held[at].song
    switch (action) {
      case 'pause': case 'resume': {
        const paused = action === 'pause'
        await call((done, fail) => paused ? playing.pause(null, done, fail) : playing.play(null, done, fail))
        await until(() => (media()?.playerState === 'PAUSED') === paused, 1000)
        break
      }
      case 'seek': {
        const request = new (sdk().chrome.cast.media.SeekRequest)()
        request.currentTime = startingPoint(song, body.time as number)
        await call((done, fail) => playing.seek(request, done, fail))
        break
      }
      case 'next': case 'previous': {
        if (action === 'next' && !plan.held[at + 1]) await insert(take(wanted()))
        if (!plan?.held[action === 'next' ? at + 1 : at - 1]) throw new ChromeCastError(`no_${action}`)
        await call((done, fail) => action === 'next' ? playing.queueNext(done, fail) : playing.queuePrev(done, fail))
        await until(() => media()?.currentItemId !== plan?.held[at]?.id, 2000)
        look()
        break
      }
      case 'order':
        setOrder(body as unknown as CastOrder, song)
        await requeue()
        break
      case 'karaoke': {
        plan.karaoke = !!body.karaoke
        if (source(song).url !== plan.held[at].url) await again()
        else { plan.rest = future(); await requeue() }
        break
      }
      case 'sleep':
        plan.sleep = Number(body.sleep) || 0
        plan.rest = future()
        await requeue()
        break
      case 'volume': {
        const current = session()!
        if (body.level !== undefined) await limited(current.setVolume(body.level as number), replyTime)
        if (body.muted !== undefined) await limited(current.setMute(body.muted as boolean), replyTime)
      }
    }
  }

  function view(): CastView | null {
    if (!plan) return outcome
    const current = session(), playing = loading ? null : media() || last
    const entry = plan.held[plan.at], song = loading?.song || entry.song
    const state = !playing ? 'loading' : ({ PAUSED: 'paused', BUFFERING: 'buffering' } as const)[playing.playerState] || 'playing'
    return {
      song: { id: song.id, title: song.title }, state, reason: null,
      paused: state === 'paused' || loading?.autoplay === false,
      time: loading ? loading.start : playing?.getEstimatedTime() || 0, duration: playing?.media?.duration || 0,
      karaoke: plan.karaoke, sleep: Math.ceil(plan.sleep),
      volume: current && { level: current.getVolume(), muted: current.isMute(), fixed: current.getSessionObj().receiver?.volume?.controlType === 'fixed' },
      hasPrevious: plan.at > 0, hasNext: plan.at + 1 < plan.held.length || plan.rest.length > 0 || loops(),
      shuffle: plan.shuffle, repeat: plan.repeat, requested: future().filter(({ once }) => once).map(({ id }) => id),
    }
  }

  return {
    load, connect, resume, release,
    view: async () => ({ data: view() }),
    send: async (_device: string, action: CastAction, body: object = {}) => {
      await serial(() => command(action, body as Record<string, unknown>))
      return { data: view() }
    },
  }
}
