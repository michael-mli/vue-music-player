// Test fixture: a Cast device without a network, as CastPlayer's connect option.
import { NS, PLATFORM } from './cast-protocol.js'

/** A stand-in Cast device that answers the way a Chromecast does. */
export class FakeDevice {
  constructor() {
    this.app = null; this.session = 0; this.media = null; this.loads = []; this.seen = []
    this.volume = { level: 0.4, muted: false, controlType: 'attenuation' }
    this.holdLoads = false; this.refuse = new Set(); this.connections = 0
    this.connect = async ({ onMessage, onClose }) => {
      this.connections++
      this.emit = (source, namespace, payload) => queueMicrotask(() => onMessage({ source, namespace, payload }))
      this.drop = onClose
      return { send: message => this.receive(message), close: () => { this.left = true } }
    }
  }
  receiver(requestId = 0) {
    this.emit(PLATFORM, NS.receiver, { type: 'RECEIVER_STATUS', requestId, status: { volume: this.volume, applications: this.app ? [this.app] : [] } })
  }
  status(requestId = 0) {
    this.emit('web-1', NS.media, { type: 'MEDIA_STATUS', requestId, status: this.media ? [this.media] : [] })
  }
  receive({ namespace, payload }) {
    this.seen.push(payload)
    const { type, requestId } = payload
    if (type === 'PING') return this.emit(PLATFORM, NS.heartbeat, { type: 'PONG' })
    if (type === 'LAUNCH' && this.holdLaunch) { this.launched = () => { this.holdLaunch = false; this.receive({ namespace, payload }) }; return }
    if (type === 'LAUNCH') this.app = { appId: payload.appId, sessionId: 'session-1', transportId: 'web-1' }
    if (type === 'STOP') this.app = this.media = null
    if (type === 'SET_VOLUME') this.volume = { ...this.volume, ...payload.volume }
    if (namespace === NS.receiver) return this.receiver(requestId)
    if (namespace !== NS.media) return
    if (type === 'LOAD') {
      this.loads.push(payload)
      if (this.media) { this.media = { mediaSessionId: this.session, playerState: 'IDLE', idleReason: 'INTERRUPTED' }; this.status() }
      if (this.refuse.has(payload.media.contentId)) return this.emit('web-1', NS.media, { type: 'LOAD_FAILED', requestId })
      this.pending = payload
      if (!this.holdLoads) this.answerLoad()
      return
    }
    if (type === 'PAUSE') this.media.playerState = 'PAUSED'
    if (type === 'PLAY') this.media.playerState = 'PLAYING'
    if (type === 'SEEK') this.media.currentTime = payload.currentTime
    this.status(requestId)
  }
  answerLoad() {
    const { requestId, media, autoplay, currentTime } = this.pending
    this.media = { mediaSessionId: ++this.session, playerState: autoplay ? 'PLAYING' : 'PAUSED', currentTime, media: { ...media, duration: 200 } }
    this.status(requestId)
  }
  /** Updates a device sends by itself carry no media. */
  update(change) {
    const { media, ...rest } = { ...this.media, ...change }
    this.media = { ...rest, media }
    this.emit('web-1', NS.media, { type: 'MEDIA_STATUS', requestId: 0, status: [rest] })
  }
  finish() { this.update({ playerState: 'IDLE', idleReason: 'FINISHED' }) }
  get last() { return Number(this.loads.at(-1).media.contentId.match(/link\.(\d+)/)[1]) }
}
