// /api/cast: remote cast to the Cast devices at home. See cast-player.js.
import { searchDevices } from './cast-discovery.js'
import { CastError, CastPlayer } from './cast-player.js'

const MAX_UPCOMING = 500
const SEARCH_TTL = 10 * 60 * 1000
const SEARCH_SPACING = 20 * 1000 // before a page may ask for another search
const MAX_SLEEP = 24 * 60 * 60

class BadRequest extends Error {}
const check = (ok, message) => { if (!ok) throw new BadRequest(message) }
const number = (value, max, name) => {
  check(typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max, `bad ${name}`)
  return value
}
const flag = (value, name) => { check(typeof value === 'boolean', `bad ${name}`); return value }

function parseSong(value) {
  check(value && Number.isInteger(value.id) && value.id > 0 && value.id < 100000, 'bad song')
  const text = (field, limit) => (typeof field === 'string' ? field.replace(/\s+/g, ' ').trim().slice(0, limit) : '')
  return {
    id: value.id, title: text(value.title, 200) || `Song ${value.id}`, artist: text(value.artist, 200),
    ...(value.once === true ? { once: true } : {}),
  }
}

function parseOrder(body) {
  check(Array.isArray(body.upcoming) && body.upcoming.length <= MAX_UPCOMING, 'bad upcoming')
  check(['none', 'one', 'all'].includes(body.repeat), 'bad repeat')
  return { upcoming: body.upcoming.map(parseSong), shuffle: flag(body.shuffle, 'shuffle'), repeat: body.repeat }
}

export function createCastDevices({ networks, describe, search = searchDevices, createPlayer = (device, options) => new CastPlayer(device, options), log }) {
  const devices = new Map(), players = new Map()
  let searchedAt = -Infinity, searching = null

  async function refresh(force) {
    const age = performance.now() - searchedAt
    if (!searching && age > (force ? SEARCH_SPACING : SEARCH_TTL)) {
      searching = search({ networks }).then(found => {
        searchedAt = performance.now()
        if (!found.length) return // heard nothing: keep the devices known before
        for (const id of devices.keys()) if (!players.get(id)?.connection) devices.delete(id)
        for (const device of found) {
          devices.set(device.id, device)
          if (players.has(device.id)) players.get(device.id).device = device
        }
      }).finally(() => { searching = null })
    }
    if (searching) await searching
  }

  return {
    async list(force = false) {
      await refresh(force)
      return [...devices.values()].sort((a, b) => a.name.localeCompare(b.name))
        .map(({ id, name, model, video }) => ({ id, name, model, video, playing: players.get(id)?.view() ?? null }))
    },
    async player(id) {
      if (!devices.has(id)) await refresh(false)
      const device = devices.get(id)
      if (!device) return null
      if (!players.has(id)) players.set(id, createPlayer(device, { describe, log }))
      return players.get(id)
    },
    view: id => players.get(id)?.view() ?? null,
    close() { for (const player of players.values()) player.close() },
  }
}

export function registerCastRoutes(app, { authMiddleware, requireAdmin, networks, mediaBaseUrl, isKaraokeSong, isImportedSong, lyricVideo = () => null, coverQuery = () => '', ...options }) {
  const base = mediaBaseUrl.replace(/\/+$/, '')
  // The device gets only links built here, from a song id.
  const describe = ({ id, title, artist }, karaoke, screen) => {
    const imported = isImportedSong(id), instrumental = karaoke && isKaraokeSong(id)
    const video = screen ? lyricVideo(id, instrumental) : null
    return {
      title, artist, video: video?.step,
      url: video ? base + video.path : instrumental ? `${base}/karaoke/link.${id}.instrumental.mp3`
        : imported ? `${base}/api/dig/files/link.${id}.mp3` : `${base}/data/link.${id}.mp3`,
      poster: imported ? `${base}/api/dig/poster/${id}` : `${base}/data/poster/link.${id}.jpg${coverQuery(id)}`,
    }
  }
  const cast = createCastDevices({ networks, describe, ...options })

  const actions = {
    pause: player => player.setPaused(true),
    resume: player => player.setPaused(false),
    next: player => player.next(),
    previous: player => player.previous(),
    stop: player => player.stop(),
    seek: (player, body) => player.seek(number(body.time, 86400, 'time')),
    karaoke: (player, body) => player.setKaraoke(flag(body.karaoke, 'karaoke')),
    sleep: (player, body) => player.setSleep(number(body.sleep, MAX_SLEEP, 'sleep')),
    order: (player, body) => player.reorder({
      ...parseOrder(body), ...(body.karaoke !== undefined ? { karaoke: flag(body.karaoke, 'karaoke') } : {}),
    }),
    volume: (player, body) => player.setVolume({
      ...(body.level !== undefined ? { level: number(body.level, 1, 'level') } : {}),
      ...(body.muted !== undefined ? { muted: flag(body.muted, 'muted') } : {}),
    }),
    play: (player, body) => player.play({
      song: parseSong(body.song), start: number(body.start ?? 0, 86400, 'start'), autoplay: flag(body.autoplay ?? true, 'autoplay'),
      karaoke: flag(body.karaoke, 'karaoke'), 
      ...(body.sleep !== undefined ? { sleep: number(body.sleep, MAX_SLEEP, 'sleep') } : {}), ...parseOrder(body),
    }),
  }

  const handle = work => async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      res.json({ success: true, data: await work(req) })
    } catch (error) {
      if (error instanceof BadRequest) return res.status(400).json({ success: false, code: 'bad_request', message: error.message })
      if (error instanceof CastError) {
        const status = ['unreachable', 'launch_failed'].includes(error.message) ? 502 : error.message === 'unknown_device' ? 404 : 409
        return res.status(status).json({ success: false, code: error.message, message: error.message })
      }
      console.error('[cast]', error)
      res.status(500).json({ success: false, code: 'failed', message: 'cast failed' })
    }
  }

  const admin = [authMiddleware, requireAdmin]
  app.get('/api/cast', ...admin, handle(req => cast.list(req.query.refresh === '1')))
  app.get('/api/cast/:device', ...admin, handle(req => cast.view(req.params.device)))
  app.post('/api/cast/:device/:action', ...admin, handle(async req => {
    const action = Object.hasOwn(actions, req.params.action) ? actions[req.params.action] : null
    check(action, 'unknown action')
    const player = await cast.player(req.params.device)
    if (!player) throw new CastError('unknown_device')
    return action(player, req.body || {})
  }))
  return cast
}
