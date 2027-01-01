// Remote cast: this server plays music on a Cast device at home, and pages are its remote.
//
// A web page can only cast from Chrome, on the device's own Wi-Fi, and only while it stays open. Here
// the server is the sender, so any browser on any network can control it and the music goes on with
// every page closed. The device fetches the MP3 itself from the public site.
//
// The server gives the device one song at a time and loads the next when that one ends, so the order,
// repeat, karaoke and sleep timer can change at any moment without editing a queue on the device.
import { startingPoint } from './tv-lyrics.js'
import { connect as openConnection, DEFAULT_RECEIVER, NS, PLATFORM } from './cast-protocol.js'

const SENDER = 'sender-music'
const ACTIVE = new Set(['loading', 'playing'])
const LOAD_ERRORS = new Set(['LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST', 'INVALID_PLAYER_STATE', 'ERROR'])
const MAX_HISTORY = 50
const MAX_FAILURES = 5

const TIMING = {
  tick: 1000,
  poll: 2000,      // between status requests while a song plays
  ping: 5000,
  silence: 30000,  // without a message before the connection counts as lost
  reply: 5000,
  launch: 20000,
  load: 20000,     // for the device to answer a load
  stuck: 10000,    // idle without a reason before the song counts as failed
  keep: 120000,    // an ended cast stays connected and visible this long
}

export class CastError extends Error {}

export class CastPlayer {
  /**
   * @param device {id, name, address, port}
   * @param describe (song, karaoke, screen) => {url, video, poster, artist, title}: what the device is
   *   given for a song; with a screen it may be a video, which shows the lyrics. video is then the
   *   seconds between the places it can start from
   */
  constructor(device, { describe, log = console.log, timing = {}, connect = openConnection, now = () => performance.now() }) {
    this.device = device
    this.describe = describe
    this.timing = { ...TIMING, ...timing }
    this.connect = connect
    this.now = now
    this.log = text => log(`[cast] ${device.name}: ${text}`)
    this.connection = null
    this.opening = null
    this.launching = null
    this.timer = null
    this.requestId = 0
    this.waiting = new Map()  // request id -> resolve
    this.app = null           // {sessionId, transportId} of the receiver this server plays in
    this.volume = null        // {level, muted, fixed}
    this.media = null         // the device's latest media status, and when it came
    this.playback = null
    this.heardAt = this.pingedAt = this.polledAt = this.tickedAt = this.usedAt = 0
  }

  // ─── Connection ─────────────────────────────────────────────────────────

  async open() {
    if (this.connection) return
    this.opening ??= this.connect({
      address: this.device.address, port: this.device.port,
      onMessage: message => this.handle(message),
      onClose: () => this.dropped('the connection closed'),
    }).then(connection => {
      this.connection = connection
      this.app = null
      this.heardAt = this.pingedAt = this.polledAt = this.tickedAt = this.now()
      this.send(PLATFORM, NS.connection, { type: 'CONNECT' })
      this.timer = setInterval(() => this.tick(), this.timing.tick)
    }, () => { throw new CastError('unreachable') }).finally(() => { this.opening = null })
    await this.opening
  }

  dropped(why) {
    const connection = this.connection
    clearInterval(this.timer)
    this.connection = this.app = null
    connection?.close()
    for (const resolve of this.waiting.values()) resolve(null)
    this.waiting.clear()
    this.end('lost', why)
  }

  /** Leave the device. The receiver stops by itself once the sender that launched it is gone. */
  close() {
    if (!this.connection) return
    if (this.app) this.send(this.app.transportId, NS.connection, { type: 'CLOSE' })
    this.dropped('the server left')
  }

  send(destination, namespace, payload) {
    this.connection?.send({ source: SENDER, destination, namespace, payload })
  }

  request(destination, namespace, payload) {
    const requestId = ++this.requestId
    this.send(destination, namespace, { ...payload, requestId })
    return requestId
  }

  /** The device's answer to a request, or null when it gives none in time. */
  ask(destination, namespace, payload, timeout = this.timing.reply) {
    const requestId = this.request(destination, namespace, payload)
    return new Promise(resolve => {
      const timer = setTimeout(() => done(null), timeout)
      const done = reply => { clearTimeout(timer); this.waiting.delete(requestId); resolve(reply) }
      this.waiting.set(requestId, done)
    })
  }

  askMedia(payload) {
    return this.ask(this.app.transportId, NS.media, { ...payload, mediaSessionId: this.playback.mediaSessionId })
  }

  // ─── What the device says ───────────────────────────────────────────────

  handle({ source, namespace, payload }) {
    this.heardAt = this.now()
    if (!payload || typeof payload !== 'object') return
    const { type, requestId } = payload
    if (namespace === NS.heartbeat && type === 'PING') this.send(source || PLATFORM, NS.heartbeat, { type: 'PONG' })
    else if (namespace === NS.connection && type === 'CLOSE') {
      if (source === PLATFORM) return this.dropped('the device closed the connection')
      if (source === this.app?.transportId) { this.app = null; this.end('ended', 'the receiver closed') }
    } else if (namespace === NS.receiver && type === 'RECEIVER_STATUS') this.receiverStatus(payload.status || {})
    else if (namespace === NS.media && source === this.app?.transportId) {
      if (type === 'MEDIA_STATUS') this.mediaStatus(payload.status?.[0] || null, requestId)
      else if (LOAD_ERRORS.has(type) && requestId && requestId === this.playback?.loadRequest) {
        this.playback.loadRequest = null
        if (type === 'LOAD_CANCELLED') this.end('ended', 'another load took the device')
        else this.songFailed(type)
      }
    }
    this.waiting.get(requestId)?.(payload)
  }

  receiverStatus(status) {
    if (typeof status.volume?.level === 'number') {
      this.volume = { level: status.volume.level, muted: !!status.volume.muted, fixed: status.volume.controlType === 'fixed' }
    }
    if (this.app && !(status.applications || []).some(app => app?.sessionId === this.app.sessionId)) {
      this.app = null
      this.end('ended', 'the receiver stopped or another app took the device')
    }
  }

  mediaStatus(status, requestId) {
    const playback = this.playback
    if (!playback || !ACTIVE.has(playback.state)) { this.media = status && { ...status, at: this.now() }; return }
    if (playback.loadRequest) {
      // While a load is on its way, any other status may still describe the song before.
      if (requestId !== playback.loadRequest) return
      playback.loadRequest = null
      playback.mediaSessionId = status?.mediaSessionId ?? null
    } else if (status && playback.mediaSessionId === null) playback.mediaSessionId = status.mediaSessionId
    else if (status && status.mediaSessionId !== playback.mediaSessionId) {
      // A late word on the song before is not news; something newer that plays is another sender's.
      if (status.playerState === 'IDLE' || status.mediaSessionId < playback.mediaSessionId) return
      this.media = { ...status, at: this.now() }
      return this.end('ended', 'another sender plays something else')
    }
    // Updates may leave the media out; its duration comes with the replies.
    if (status && typeof status.media?.duration === 'number') playback.duration = status.media.duration
    this.media = status && { ...status, at: this.now() }
    const state = status?.playerState
    if (state === 'PLAYING' || state === 'PAUSED' || state === 'BUFFERING') {
      playback.idleSince = null
      if (playback.state === 'loading') playback.state = 'playing'
      if (state === 'PLAYING') playback.failures = 0
    } else if (state === 'IDLE' && status.idleReason === 'FINISHED') this.songFinished()
    else if (state === 'IDLE' && status.idleReason === 'ERROR') this.songFailed('playback error')
    else if (state === 'IDLE' && ['CANCELLED', 'INTERRUPTED'].includes(status.idleReason)) this.end('ended', `stopped on the device (${status.idleReason})`)
    else playback.idleSince ??= this.now()
  }

  /** Once a second. This runs outside any request, where an error would end the whole server. */
  tick() {
    try { this.work() } catch (error) { this.dropped(`error: ${error.message}`) }
  }

  work() {
    const now = this.now(), playback = this.playback, active = ACTIVE.has(playback?.state)
    const elapsed = Math.min(5, (now - this.tickedAt) / 1000)
    this.tickedAt = now
    if (now - this.heardAt > this.timing.silence) return this.dropped('the device went silent')
    if (now - this.pingedAt >= this.timing.ping) { this.pingedAt = now; this.send(PLATFORM, NS.heartbeat, { type: 'PING' }) }
    if (this.app && now - this.polledAt >= this.timing.poll) {
      this.polledAt = now
      this.request(this.app.transportId, NS.media, { type: 'GET_STATUS' })
    }
    if (!active) {
      // The device stops when the sender that launched its receiver leaves, so stay while it plays
      // something, even another sender's.
      const busy = this.app && ['PLAYING', 'BUFFERING', 'PAUSED'].includes(this.media?.playerState)
      if (!busy && now - Math.max(this.usedAt, playback?.endedAt ?? 0) > this.timing.keep) { this.playback = null; this.close() }
      return
    }
    if (playback.sleep > 0 && this.media?.playerState === 'PLAYING') {
      playback.sleep -= elapsed
      if (playback.sleep <= 0) { playback.sleep = 0; return this.stop('the sleep timer ran out', 'sleep') }
    }
    if (playback.loadRequest && now - playback.loadedAt > this.timing.load) {
      playback.loadRequest = null
      this.songFailed('the load was never answered')
    } else if (playback.idleSince !== null && now - playback.idleSince > this.timing.stuck) this.songFailed('the device stayed idle')
  }

  // ─── Songs ──────────────────────────────────────────────────────────────

  end(state, why, reason = null) {
    const playback = this.playback
    if (!playback || !ACTIVE.has(playback.state)) return
    playback.time = this.position()
    Object.assign(playback, { state, reason, loadRequest: null, idleSince: null, endedAt: this.now() })
    this.log(`${state}: ${why}`)
  }

  load(song, { start = 0, autoplay = true, screen = this.device.video } = {}) {
    const playback = this.playback
    const { url, video, title, artist, poster } = this.describe(song, playback.karaoke, screen)
    start = startingPoint(start, video)
    Object.assign(playback, {
      song, url, video, start, state: 'loading', autoplay, duration: 0, mediaSessionId: null, idleSince: null, loadedAt: this.now(),
    })
    this.media = null
    playback.loadRequest = this.request(this.app.transportId, NS.media, {
      type: 'LOAD', autoplay, currentTime: start,
      media: {
        contentId: url, contentUrl: url, contentType: video ? 'video/mp4' : 'audio/mpeg', streamType: 'BUFFERED',
        metadata: { metadataType: video ? 0 : 3, title, ...(artist ? { [video ? 'subtitle' : 'artist']: artist } : {}), images: [{ url: poster }] },
      },
    })
    this.log(`song #${song.id}${video ? ' with lyrics' : ''}${start ? ` from ${Math.round(start)}s` : ''}`)
  }

  /** Move to the next song. Returns false when there is none. */
  advance() {
    const playback = this.playback
    if (!playback.upcoming.length && this.loops()) playback.upcoming = playback.cycle.slice()
    const next = playback.upcoming.shift()
    if (!next) return false
    playback.history.push(playback.song)
    if (playback.history.length > MAX_HISTORY) playback.history.shift()
    this.load(next)
    return true
  }

  songFinished() {
    const playback = this.playback
    // A song someone asked for plays before the current one repeats.
    if (playback.repeat === 'one' && !playback.upcoming[0]?.once) this.load(playback.song)
    else if (!this.advance()) this.end('ended', 'the last song finished', 'finished')
  }

  songFailed(why) {
    const playback = this.playback
    if (playback.video) {
      this.log(`song #${playback.song.id}: its lyric video failed (${why}), playing the music alone`)
      const loading = playback.state === 'loading'
      return this.load(playback.song, { start: loading ? playback.start : this.position(), autoplay: loading ? playback.autoplay : true, screen: false })
    }
    playback.failures++
    this.log(`song #${playback.song.id} failed: ${why}`)
    if (playback.failures >= MAX_FAILURES || !this.advance()) this.end('failed', why)
  }

  /** Shuffled music goes on for ever, as it does in the page's own player. */
  loops() { return this.playback.shuffle || this.playback.repeat === 'all' }

  setOrder({ upcoming, shuffle, repeat }) {
    const playback = this.playback
    Object.assign(playback, {
      upcoming: upcoming.slice(), shuffle, repeat,
      cycle: [playback.song, ...upcoming].filter(song => !song.once),
    })
  }

  // ─── Commands ───────────────────────────────────────────────────────────

  async launch() {
    const running = reply => {
      const app = (reply?.status?.applications || []).find(item => item?.appId === DEFAULT_RECEIVER && item.transportId)
      return app && { sessionId: app.sessionId, transportId: app.transportId }
    }
    const status = await this.ask(PLATFORM, NS.receiver, { type: 'GET_STATUS' })
    if (!status) throw new CastError('unreachable')
    let app = running(status)
    if (!app) {
      const end = this.now() + this.timing.launch
      let reply = await this.ask(PLATFORM, NS.receiver, { type: 'LAUNCH', appId: DEFAULT_RECEIVER }, this.timing.launch)
      while (!(app = running(reply)) && reply?.type !== 'LAUNCH_ERROR' && this.connection && this.now() < end) {
        await new Promise(resolve => setTimeout(resolve, Math.min(500, this.timing.tick)))
        reply = await this.ask(PLATFORM, NS.receiver, { type: 'GET_STATUS' })
      }
      if (!app) throw new CastError('launch_failed')
    }
    this.app = app
    this.send(app.transportId, NS.connection, { type: 'CONNECT' })
  }

  /** Start casting, or play another song on this cast (its sleep timer runs on). Resolves once the song is on its way; its state follows in view(). */
  async play({ song, start, autoplay, karaoke, sleep, ...order }) {
    this.usedAt = this.now() // stay connected while the device wakes up
    await this.open()
    if (!this.app) await (this.launching ??= this.launch().finally(() => { this.launching = null }))
    if (!this.app) throw new CastError('unreachable')
    const before = ACTIVE.has(this.playback?.state) ? this.playback : null
    const history = before ? before.history : []
    if (before && before.song.id !== song.id) history.push(before.song)
    this.playback = {
      song, state: 'loading', reason: null, karaoke, sleep: sleep ?? before?.sleep ?? 0,
      history: history.slice(-MAX_HISTORY), upcoming: [], cycle: [], shuffle: false, repeat: 'none',
      failures: 0, duration: 0, time: 0, loadRequest: null, mediaSessionId: null, idleSince: null, endedAt: 0,
    }
    this.setOrder(order)
    this.load(song, { start, autoplay })
    return this.view()
  }

  active() {
    if (!this.app || !ACTIVE.has(this.playback?.state)) throw new CastError('not_playing')
    return this.playback
  }

  async setPaused(paused) {
    const playback = this.active()
    // Nothing to pause until the device has the song: load it again the other way.
    if (playback.state === 'loading') {
      if (playback.autoplay === paused) this.load(playback.song, { start: playback.start, autoplay: !paused })
    } else await this.askMedia({ type: paused ? 'PAUSE' : 'PLAY' })
    return this.view()
  }

  async seek(time) {
    const playback = this.active()
    if (playback.state === 'loading') this.load(playback.song, { start: time, autoplay: playback.autoplay })
    else await this.askMedia({ type: 'SEEK', currentTime: startingPoint(time, playback.video) })
    return this.view()
  }

  next() {
    this.active()
    if (!this.advance()) throw new CastError('no_next')
    return this.view()
  }

  previous() {
    const playback = this.active(), song = playback.history.pop()
    if (!song) throw new CastError('no_previous')
    playback.upcoming.unshift(playback.song)
    this.load(song)
    return this.view()
  }

  /** Change what follows the current song, and how it is sung; the current song plays on. */
  reorder({ karaoke, ...order }) {
    const playback = this.active()
    if (karaoke !== undefined) playback.karaoke = karaoke
    this.setOrder(order)
    return this.view()
  }

  setKaraoke(karaoke) {
    const playback = this.active()
    playback.karaoke = karaoke
    if (this.describe(playback.song, karaoke, this.device.video).url !== playback.url) {
      const loading = playback.state === 'loading'
      this.load(playback.song, {
        start: loading ? playback.start : this.position(),
        autoplay: loading ? playback.autoplay : this.media?.playerState !== 'PAUSED',
      })
    }
    return this.view()
  }

  setSleep(seconds) { this.active().sleep = seconds; return this.view() }

  async setVolume(volume) {
    this.active()
    await this.ask(PLATFORM, NS.receiver, { type: 'SET_VOLUME', volume })
    return this.view()
  }

  stop(why = 'stopped from a page', reason = 'stopped') {
    // Once the cast has ended, whatever plays there is someone else's.
    if (!this.app || !ACTIVE.has(this.playback?.state)) return this.view()
    this.end('ended', why, reason)
    this.request(PLATFORM, NS.receiver, { type: 'STOP', sessionId: this.app.sessionId })
    this.app = null
    return this.view()
  }

  // ─── View ───────────────────────────────────────────────────────────────

  position() {
    const playback = this.playback
    if (playback.state === 'loading') return playback.start
    if (!this.media) return playback.time
    const since = this.media.playerState === 'PLAYING' ? (this.now() - this.media.at) / 1000 : 0
    const time = (this.media.currentTime || 0) + since
    return playback.duration ? Math.min(time, playback.duration) : time
  }

  /** What this server plays on the device, or how its last cast ended a moment ago, or null. */
  view() {
    const playback = this.playback
    if (!playback || (!ACTIVE.has(playback.state) && this.now() - playback.endedAt > this.timing.keep)) return null
    const state = playback.state === 'playing'
      ? { PAUSED: 'paused', BUFFERING: 'buffering' }[this.media?.playerState] || 'playing'
      : playback.state
    return {
      song: { id: playback.song.id, title: playback.song.title }, state, reason: playback.reason,
      paused: state === 'paused' || (state === 'loading' && !playback.autoplay),
      time: ACTIVE.has(playback.state) ? this.position() : playback.time, duration: playback.duration,
      karaoke: playback.karaoke, sleep: Math.ceil(playback.sleep || 0), volume: this.volume,
      hasPrevious: playback.history.length > 0,
      hasNext: playback.upcoming.length > 0 || (this.loops() && playback.cycle.length > 0),
      shuffle: playback.shuffle, repeat: playback.repeat,
      requested: playback.upcoming.filter(song => song.once).map(song => song.id),
    }
  }
}
