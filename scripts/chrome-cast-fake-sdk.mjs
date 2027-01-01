// Google's Cast sender SDK with a Cast device behind it, for tests. It does what a Chromecast with the
// default receiver did when it was tried: entries are numbered on across loads, a request about an
// unknown entry is never answered, a song's media session comes a moment after its load, and after
// the last song the media session is gone while the session stays. Self-contained: tests also put its
// source into a page. The device lives in `storage`, so it outlasts the page.
export function installFakeCast(window, storage) {
  const KEY = 'fake-cast-device', listeners = { session: [], player: [] }, soon = work => setTimeout(work, 5)
  const blank = { session: null, entries: [], at: -1, state: null, time: 0, since: 0, repeat: 'REPEAT_OFF', media: 0, next: 1, volume: 0.5, muted: false, loads: [] }
  const device = { ...blank, ...JSON.parse(storage.getItem(KEY) || '{}') }
  let joined = false, handle = null, pick = 'Kitchen TV', capabilities = ['video_out', 'audio_out']
  const time = () => device.time + (device.state === 'PLAYING' ? (Date.now() - device.since) / 1000 : 0)
  const mark = at => { device.time = at; device.since = Date.now() }
  const changed = () => { storage.setItem(KEY, JSON.stringify(device)); soon(() => { for (const listener of listeners.player) listener() }) }
  const tell = sessionState => { for (const listener of listeners.session) listener({ sessionState }) }
  const go = at => {
    device.at = at
    mark(0)
    if (!device.entries[at]) { handle.idleReason = 'FINISHED'; handle = null; device.state = null } else device.state = 'PLAYING'
    changed()
  }
  const index = id => device.entries.findIndex(entry => entry.itemId === id)
  class Media {
    idleReason = null
    get mediaSessionId() { return device.media }
    get currentItemId() { return device.entries[device.at]?.itemId ?? null }
    get media() { return device.entries[device.at]?.media ?? null }
    get playerState() { return this.idleReason ? 'IDLE' : device.state }
    get repeatMode() { return device.repeat }
    getEstimatedTime() { return time() }
    play(_, done) { mark(time()); device.state = 'PLAYING'; changed(); soon(done) }
    pause(_, done) { mark(time()); device.state = 'PAUSED'; changed(); soon(done) }
    seek(request, done) { mark(request.currentTime); changed(); soon(done) }
    queueNext(done) { go(device.at + 1); soon(done) }
    queuePrev(done) { go(Math.max(0, device.at - 1)); soon(done) }
    queueSetRepeatMode(mode, done) { device.repeat = mode; changed(); soon(done) }
    queueInsertItems({ items }, done) { device.entries.push(...items.map(number)); changed(); soon(done) }
    queueRemoveItems({ itemIds }, done) {
      if (itemIds.some(id => index(id) < 0)) return
      const current = device.entries[device.at]
      device.entries = device.entries.filter(entry => !itemIds.includes(entry.itemId))
      device.at = device.entries.indexOf(current)
      changed(); soon(done)
    }
  }
  const number = ({ media }) => ({ itemId: device.next++, media: { ...media, duration: 200 } })
  const session = {
    getSessionId: () => device.session, getCastDevice: () => ({ friendlyName: pick, capabilities }), getSessionObj: () => ({ receiver: { volume: { controlType: 'attenuation' } } }),
    getMediaSession: () => handle, getVolume: () => device.volume, isMute: () => device.muted,
    async setVolume(level) { device.volume = level; changed() },
    async setMute(muted) { device.muted = muted; changed() },
    async loadMedia({ currentTime, autoplay, queueData }) {
      handle = null
      soon(() => {
        Object.assign(device, { entries: queueData.items.map(number), at: queueData.startIndex, state: autoplay ? 'PLAYING' : 'PAUSED', repeat: queueData.repeatMode, media: device.media + 1 })
        mark(currentTime)
        device.loads.push({ url: device.entries[device.at].media.contentId, type: device.entries[device.at].media.contentType, currentTime, autoplay, startIndex: queueData.startIndex, count: queueData.items.length })
        handle = new Media()
        changed()
      })
    },
    endSession(stop) {
      if (stop) Object.assign(device, { ...blank, next: device.next, loads: device.loads, volume: device.volume })
      joined = false; handle = null
      changed(); tell('SESSION_ENDED')
    },
  }
  const join = state => { joined = true; if (device.entries[device.at]) handle = new Media(); tell(state); changed() }
  const context = {
    setOptions() { if (device.session) soon(() => join('SESSION_RESUMED')) },
    getCurrentSession: () => joined ? session : null,
    addEventListener: (_, listener) => listeners.session.push(listener),
    async requestSession() {
      if (!pick) throw 'cancel'
      device.session ??= `session-${Date.now()}`
      join('SESSION_STARTED')
    },
  }
  const holder = (...names) => class { constructor(...values) { names.forEach((name, i) => { this[name] = values[i] }) } }
  window.cast = { framework: {
    CastContext: { getInstance: () => context }, CastContextEventType: { SESSION_STATE_CHANGED: 'session' },
    RemotePlayer: class {}, RemotePlayerController: class { addEventListener(_, listener) { listeners.player.push(listener) } }, RemotePlayerEventType: { ANY_CHANGE: 'any' },
  } }
  window.chrome = Object.assign(window.chrome || {}, { cast: {
    AutoJoinPolicy: { ORIGIN_SCOPED: 'origin' }, Image: holder('url'),
    media: {
      DEFAULT_MEDIA_RECEIVER_APP_ID: 'CC1AD845', StreamType: { BUFFERED: 'BUFFERED' }, MediaInfo: holder('contentId', 'contentType'), MusicTrackMediaMetadata: holder(), GenericMediaMetadata: holder(),
      QueueItem: holder('media'), LoadRequest: holder('media'), SeekRequest: holder(), QueueInsertItemsRequest: holder('items'), QueueRemoveItemsRequest: holder('itemIds'),
      QueueData: holder('id', 'name', 'description', 'repeatMode', 'items', 'startIndex', 'startTime'),
    },
  } })
  window.fakeCast = {
    device, context,
    set pick(name) { pick = name },
    /** A speaker has no 'video_out'. */
    set capabilities(list) { capabilities = list },
    /** The current song plays to its end. */
    finish() { go(device.repeat === 'REPEAT_SINGLE' ? device.at : device.at + 1) },
    /** Someone else plays something on it. */
    intrude() { device.entries = [number({ media: { contentId: 'https://example.com/other.mp3' } })]; device.at = 0; device.media++; changed() },
    songs: () => device.entries.map(entry => Number(/link\.(\d+)/.exec(entry.media.contentId)?.[1])),
  }
  window.__onGCastApiAvailable?.(true)
}
