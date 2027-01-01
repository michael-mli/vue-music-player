// Casting in a real browser: the built app, the real /api/cast routes and player, fake devices, and a
// stand-in for Google's SDK (chrome-cast-fake-sdk.mjs) where a tab casts through Chrome.
// Requires a production build (CAST_TEST_DIST, default dist), Chrome and ffmpeg. Touches no real device.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import express from '../server/node_modules/express/index.js'
import WebSocket from '../server/node_modules/ws/wrapper.mjs'
import { registerCastRoutes } from '../server/cast-routes.js'
import { CastPlayer } from '../server/cast-player.js'
import { FakeDevice } from '../server/cast-fake-device.js'
import { installFakeCast } from './chrome-cast-fake-sdk.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cast-browser-'))
const shots = process.env.CAST_TEST_SHOTS
const app = express(), pending = new Map(), errors = []
let server, chrome, socket, cast, nextId = 0, passed = 0
const check = (value, message) => { assert.ok(value, message); passed++; console.log('PASS', message) }
async function poll(work, label, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (await work()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Timeout: ' + label)
}
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextId, timeout = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)) }, 15000)
    pending.set(id, { resolve(value) { clearTimeout(timeout); resolve(value) }, reject(error) { clearTimeout(timeout); reject(error) } })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}
async function evaluate(session, expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session)
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  return result.result.value
}

/** A fake device whose songs take real time. */
class ClockedDevice extends FakeDevice {
  receive(message) {
    const now = performance.now()
    if (this.media?.playerState === 'PLAYING') this.media.currentTime += (now - this.at) / 1000
    this.at = now
    super.receive(message)
  }
}
const tv = new ClockedDevice()
const DEVICES = [
  { id: 'tv', name: 'Test TV', model: 'Chromecast', video: true, address: '192.168.0.9', port: 8009 },
  { id: 'speaker', name: 'Broken speaker', model: 'Speaker', video: false, address: '192.168.0.10', port: 8009 },
]
const store = name => `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('${name}')`
const player = store('player'), castStore = store('cast')
const shown = `[...document.querySelectorAll('[data-action="cast"]')].find(button => button.offsetParent)`
const openMenu = tab => evaluate(tab, `(${shown}).click()`)
const pick = name => `[...document.querySelectorAll('[data-cast-device="${name}"]')].find(button => button.offsetParent)`
const songId = tab => evaluate(tab, `${player}.currentSong?.id`)
const localPaused = tab => evaluate(tab, `${player}.audioElement.paused`)
const shoot = async (tab, name) => {
  if (!shots) return
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' }, tab)
  await fs.writeFile(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'))
}

try {
  const media = path.join(root, 'track.mp3')
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=200', '-codec:a', 'libmp3lame', '-b:a', '32k', media])
  app.use(express.json({ limit: '300kb' }))
  const users = {
    admin: { id: 1, username: 'Admin', name: 'Admin', role: 'admin', kind: 'google' },
    guest: { id: 2, username: 'Guest', name: 'Guest', role: 'user', kind: 'guest' },
  }
  const who = req => users[(req.headers.authorization || '').replace('Bearer ', '')]
  let guestAsked = 0
  cast = registerCastRoutes(app, {
    authMiddleware: (req, res, next) => (who(req) ? next() : res.sendStatus(401)),
    requireAdmin: (req, res, next) => (who(req).role === 'admin' ? next() : res.sendStatus(403)),
    networks: '', mediaBaseUrl: 'https://music.example', isKaraokeSong: id => id <= 3, isImportedSong: () => false,
    search: async () => DEVICES,
    createPlayer: (device, options) => new CastPlayer(device, { ...options, log: () => {}, timing: { tick: 200, poll: 300 },
      connect: device.id === 'tv' ? tv.connect : async () => { throw new Error('unreachable') } }),
  })
  app.use('/api/cast', (req, _res, next) => { if (who(req)?.kind === 'guest') guestAsked++; next() })
  app.get('/api/auth/me', (req, res) => (who(req) ? res.json({ success: true, data: who(req) }) : res.sendStatus(401)))
  app.get('/api/categories', (_req, res) => res.json({ success: true, data: { categories: [], assignments: [], lockedSongIds: [] } }))
  app.get('/api/*', (_req, res) => res.json({ success: true, data: [] }))
  app.get('/data/song_number.txt', (_req, res) => res.type('text').send('8'))
  app.get('/data/metadata.json', (_req, res) => res.json({ songs: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 1, { title: `Test song ${i + 1}`, duration: 200 }])) }))
  app.get('/karaoke/karaoke_manifest.json', (_req, res) => res.json({ version: 1, ids: [1, 2, 3] }))
  app.get(['/data/link.:id.mp3', '/karaoke/link.:id.instrumental.mp3'], (_req, res) => res.sendFile(media))
  const dist = path.resolve(process.env.CAST_TEST_DIST || 'dist')
  app.use(express.static(dist)); app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')))
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`

  const profile = path.join(root, 'chrome')
  chrome = spawn(process.env.CHROME_BIN || 'google-chrome', ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--mute-audio',
    '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' })
  let port
  await poll(async () => {
    try { port = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; return !!port } catch { return false }
  }, 'Chrome debug port')
  socket = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl); await once(socket, 'open')
  socket.on('message', raw => {
    const message = JSON.parse(raw)
    if (message.id) {
      const task = pending.get(message.id); pending.delete(message.id)
      message.error ? task?.reject(new Error(message.error.message)) : task?.resolve(message.result)
    } else if (message.method === 'Fetch.requestPaused' && message.params.request.url.includes('/tv-lyrics/')) {
      void cdp('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
        body: Buffer.from(JSON.stringify({ step: 4, songs: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i + 1, 'test'])), karaoke: {} })).toString('base64') }, message.sessionId)
    } else if (message.method === 'Fetch.requestPaused') {
      void cdp('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
        body: Buffer.from(`(${installFakeCast})(window, localStorage)`).toString('base64') }, message.sessionId)
    } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text)
  })
  async function openTab(token, { width, height, mobile = false, language = 'en', chromeCast = false }) {
    const { browserContextId } = await cdp('Target.createBrowserContext')
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank', browserContextId })
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
    await cdp('Page.enable', {}, sessionId); await cdp('Runtime.enable', {}, sessionId)
    await cdp('Network.enable', {}, sessionId); await cdp('Network.setBlockedURLs', { urls: ['*://lrclib.net/*', ...(chromeCast ? [] : ['*://www.gstatic.com/*'])] }, sessionId)
    if (chromeCast) await cdp('Fetch.enable', { patterns: [{ urlPattern: '*://www.gstatic.com/cv/js/sender/*' }, { urlPattern: '*://music.micstec.com/tv-lyrics/*' }] }, sessionId)
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId)
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }, sessionId)
    await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('language', '${language}'); localStorage.setItem('auth_token', '${token}')` }, sessionId)
    await cdp('Page.navigate', { url: origin + '/' }, sessionId)
    await poll(() => evaluate(sessionId, `!!document.querySelector('#app')?.__vue_app__ && !!${player}?.currentSong && ${player}.isPlaying`), 'auto-start')
    return sessionId
  }

  const guest = await openTab('guest', { width: 1280, height: 800 })
  check(await evaluate(guest, `!document.querySelector('[data-action="cast"]')`), 'guests get no cast button where the browser cannot cast by itself')
  const desk = await openTab('admin', { width: 1280, height: 800 })
  // The admin's bar is the fullest one: every action, the cast button and the volume slider.
  for (const width of [640, 768, 1024, 1280, 1920]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, desk)
    const bar = await evaluate(desk, `(() => {
      const bar = document.querySelector('[data-player-bar]') || [...document.querySelectorAll('.volume-control')].at(-1).closest('.h-24')
      const box = element => { const { left, right, top, bottom } = element.getBoundingClientRect(); return { left, right, top, bottom } }
      const slider = bar.querySelector('.volume-control'), parts = [...bar.querySelectorAll('button'), slider, bar.querySelector('.progress-bar-wrapper')].map(box)
      const overlaps = parts.some((a, i) => parts.slice(i + 1).some(b => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1))
      const edge = box(bar), inside = parts.every(a => a.left >= edge.left && a.right <= edge.right && a.top >= edge.top && a.bottom <= edge.bottom)
      return { slider: slider.getBoundingClientRect().width, overlaps, inside }
    })()`)
    check(bar.slider >= 80 && !bar.overlaps && bar.inside, `the player bar fits a ${width}px window, volume slider included (${JSON.stringify(bar)})`)
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, desk)
  const slider = await evaluate(desk, `(() => { const { left, top, width, height } = [...document.querySelectorAll('.volume-control')].find(element => element.offsetParent).getBoundingClientRect(); return { left, width, y: top + height / 2 } })()`)
  const mouse = (type, part, y = slider.y) => cdp('Input.dispatchMouseEvent', { type, x: slider.left + slider.width * part, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 }, desk)
  const sound = () => evaluate(desk, `(({ volume, muted }) => ({ volume, muted }))(${player}.audioElement)`)
  await evaluate(desk, `${player}.isMuted || ${player}.toggleMute()`)
  check((await sound()).muted, 'the page is muted')
  await mouse('mousePressed', 0.25)
  check(Math.abs((await sound()).volume - 0.25) < 0.02 && !(await sound()).muted, 'pressing the volume slider sets the volume and ends mute')
  await mouse('mouseMoved', 0.75, slider.y - 60)
  check(Math.abs((await sound()).volume - 0.75) < 0.02, 'dragging it changes the volume, also with the pointer off the slider')
  await mouse('mouseReleased', 0.75, slider.y - 60)
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: slider.left, y: slider.y }, desk)
  check(Math.abs((await sound()).volume - 0.75) < 0.02, 'and letting go ends the drag')
  await evaluate(desk, `${player}.seek(50)`)
  await evaluate(desk, `${player}.setVolume(0.6)`)
  const first = await songId(desk)
  await openMenu(desk)
  await poll(() => evaluate(desk, `!!${pick('Test TV')}`), 'device list')
  await shoot(desk, 'desktop-menu')
  await evaluate(desk, `${pick('Test TV')}.click()`)
  await poll(() => evaluate(desk, `${castStore}.view?.state === 'playing'`), 'cast start')
  check(tv.last === first && tv.loads[0].currentTime >= 50 && tv.loads[0].currentTime < 55, 'the TV takes over the song where the page was')
  check(await localPaused(desk), 'the page itself falls silent')
  check(await evaluate(desk, `document.body.innerText.includes('Playing on Test TV')`), 'the player bar names the TV')
  check(await evaluate(desk, `${player}.volume`) === 0.4, 'the volume control shows the TV\'s volume')
  const before = await evaluate(desk, `${player}.currentTime`)
  await new Promise(resolve => setTimeout(resolve, 1500))
  const moved = await evaluate(desk, `${player}.currentTime`) - before
  check(moved > 1.1 && moved < 1.9, 'the clock follows the TV')
  await openMenu(desk)
  await poll(() => evaluate(desk, `!!document.querySelector('.cast-control input[type=range]')`), 'volume in the menu')
  await new Promise(resolve => setTimeout(resolve, 300)) // colour transitions
  await shoot(desk, 'desktop-casting')
  await openMenu(desk)

  await evaluate(desk, `${player}.togglePlay()`)
  await poll(() => tv.media.playerState === 'PAUSED', 'pause')
  await evaluate(desk, `for (const at of [60, 70, 80, 90]) ${player}.seek(at)`)
  await poll(() => tv.media.currentTime === 90, 'seek')
  check(tv.seen.filter(item => item.type === 'SEEK').length <= 2, 'pause works, and a dragged slider sends its last place only')
  await evaluate(desk, `${player}.togglePlay()`)
  await evaluate(desk, `${player}.setVolume(0.25)`)
  await poll(() => tv.media.playerState === 'PLAYING' && tv.volume.level === 0.25, 'resume and volume')
  await evaluate(desk, `${player}.nextSong()`)
  await poll(async () => tv.last !== first && await songId(desk) === tv.last, 'next')
  check(await localPaused(desk), 'next plays the following song on the TV only')
  await evaluate(desk, `${player}.previousSong()`)
  await poll(async () => tv.last === first && await songId(desk) === first, 'previous')
  check(true, 'previous goes back')

  await evaluate(desk, `(async () => { const s = ${store('songs')}.songs, song = s.find(item => item.id === 2); if (${player}.shuffle) ${player}.toggleShuffle(); await ${player}.playSong(song, s, s.indexOf(song)) })()`)
  await poll(() => tv.last === 2, 'chosen song')
  await evaluate(desk, `${player}.toggleKaraoke()`)
  await poll(() => tv.loads.at(-1).media.contentId.includes('link.2.instrumental'), 'karaoke')
  check(true, 'choosing a song and switching karaoke reach the TV')
  await evaluate(desk, `${player}.enqueueSong(${store('songs')}.songs.find(item => item.id === 7))`)
  await poll(() => evaluate(desk, `${castStore}.view?.requested.includes(7)`), 'request')
  tv.finish()
  await poll(async () => await songId(desk) === 7 && await evaluate(desk, `${player}.requestedQueue.length === 0`), 'requested song')
  check(tv.last === 7, 'a requested song plays next when the song ends, and leaves the request list')

  const loads = tv.loads.length
  await cdp('Page.reload', {}, desk)
  await poll(() => evaluate(desk, `document.querySelector('#app')?.__vue_app__ && ${castStore}?.view?.state === 'playing' && ${player}.currentSong?.id === 7`).catch(() => false), 'reattach')
  await new Promise(resolve => setTimeout(resolve, 800))
  check(await localPaused(desk) && tv.loads.length === loads && await evaluate(desk, `!${player}.shuffle`), 'a reloaded page picks up the cast without disturbing it')

  const phone = await openTab('admin', { width: 375, height: 760, mobile: true, language: 'zh' })
  for (const width of [320, 375, 430, 639]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 760, deviceScaleFactor: 1, mobile: true }, phone)
    const bar = await evaluate(phone, `(() => {
      const bar = document.querySelector('[data-phone-bar]') || document.querySelector('.song-range-container').closest('[data-song-swipe]')
      const edge = bar.getBoundingClientRect(), boxes = [...bar.querySelectorAll('button')].map(button => button.getBoundingClientRect())
      const play = [...bar.querySelectorAll('button')].find(button => button.classList.contains('bg-white')).getBoundingClientRect()
      const overlaps = boxes.some((a, i) => boxes.slice(i + 1).some(b => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1))
      return { round: play.width === play.height, smallest: Math.min(...boxes.map(({ width, height }) => Math.min(width, height))), overlaps, height: edge.height,
        inside: boxes.every(a => a.left >= edge.left && a.right <= edge.right && a.top >= edge.top && a.bottom <= edge.bottom) }
    })()`)
    // What floats above the bar (cast menu, recorder) stands 160px from the bottom.
    check(bar.round && bar.smallest >= 32 && !bar.overlaps && bar.inside && bar.height <= 160, `the phone bar fits a ${width}px screen, with buttons a thumb can hit (${JSON.stringify(bar)})`)
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 760, deviceScaleFactor: 1, mobile: true }, phone)
  await openMenu(phone)
  await poll(() => evaluate(phone, `!!${pick('Test TV')}`), 'phone device list')
  await shoot(phone, 'phone-menu')
  const box = await evaluate(phone, `(() => { const r = ${pick('Test TV')}.parentElement.getBoundingClientRect(); return [r.left, r.right, r.top, r.bottom] })()`)
  check(box[0] >= 0 && box[1] <= 375 && box[2] >= 0 && box[3] <= 760, 'the phone menu fits the screen')
  await evaluate(phone, `${pick('Test TV')}.click()`)
  await poll(async () => await songId(phone) === 7 && await localPaused(phone), 'phone joins')
  check(tv.loads.length === loads, 'another device of the admin becomes a second remote')
  await shoot(phone, 'phone-casting')
  await evaluate(phone, `${player}.togglePlay()`)
  await poll(() => evaluate(desk, `!${player}.isPlaying`), 'pause seen by the other page')
  await evaluate(phone, `${player}.togglePlay()`)
  await poll(() => evaluate(desk, `${player}.isPlaying`), 'resume seen by the other page')
  check(true, 'both remotes show the same state')

  await evaluate(desk, `${player}.seek(120)`)
  await poll(() => tv.media.currentTime >= 120, 'seek before coming back')
  await openMenu(desk)
  await evaluate(desk, `[...document.querySelectorAll('[role=menuitem]')].find(item => item.offsetParent && item.textContent.includes('This device')).click()`)
  await poll(async () => !tv.app && !await localPaused(desk), 'back to the page')
  // The place is set once the page knows the song's length; until then the element stands at 0.
  await poll(() => evaluate(desk, `${player}.audioElement.currentTime > 1`), 'place restored')
  const back = await evaluate(desk, `${player}.audioElement.currentTime`)
  check(back >= 119 && back < 126 && await songId(desk) === 7, `the music comes back to the page at the same place (${back.toFixed(1)})`)
  check(await evaluate(desk, `${player}.volume`) === 0.8, 'with the page\'s own volume')
  await poll(() => evaluate(phone, `!${castStore}.device && ${player}.audioElement.paused && !${player}.isPlaying`), 'phone lets go')
  check(true, 'the other remote lets go quietly')

  await openMenu(desk); await poll(() => evaluate(desk, `!!${pick('Broken speaker')}`), 'speaker')
  await evaluate(desk, `${pick('Broken speaker')}.click()`)
  await poll(() => evaluate(desk, `document.body.innerText.includes('Broken speaker did not answer')`), 'unreachable notice')
  await poll(async () => !await localPaused(desk), 'music goes on here')
  check(await evaluate(desk, `!${castStore}.device`), 'a device that does not answer leaves the music playing here')

  await poll(() => evaluate(desk, `!${pick('Test TV')}.disabled`), 'menu ready again')
  await evaluate(desk, `${pick('Test TV')}.click()`)
  await poll(() => evaluate(desk, `${castStore}.view?.state === 'playing'`), 'cast again')
  tv.app = { appId: 'YouTube', sessionId: 'other', transportId: 'other' }; tv.receiver()
  await poll(() => evaluate(desk, `!${castStore}.device && document.body.innerText.includes('Casting to Test TV ended')`), 'taken over')
  await new Promise(resolve => setTimeout(resolve, 700))
  check(await localPaused(desk) && await evaluate(desk, `!${player}.isPlaying`), 'when someone else takes the TV, the page says so and stays quiet')
  await evaluate(desk, `${player}.togglePlay()`)
  await poll(async () => !await localPaused(desk), 'local play')
  check(true, 'and plays here again when asked')
  await openMenu(desk); await poll(() => evaluate(desk, `!!${pick('Test TV')}`), 'menu')
  await evaluate(desk, `${player}.queue = [${player}.currentSong]; ${player}.shuffle = false; ${pick('Test TV')}.click()`)
  await poll(() => evaluate(desk, `${castStore}.view?.state === 'playing'`), 'cast a single song')
  tv.finish()
  await poll(() => evaluate(desk, `!${castStore}.device && document.body.innerText.includes('played the last song')`), 'finished')
  check(await evaluate(desk, `${player}.currentTime`) === 0, 'after the last song, the page is ready to play it from its start')

  // ─── Chrome's own Cast, for everyone ───
  const near = await openTab('guest', { width: 1280, height: 800, chromeCast: true })
  const tvHere = expression => evaluate(near, `(({ device, songs }) => (${expression}))(window.fakeCast)`)
  const nearId = () => songId(near)
  await poll(() => evaluate(near, `!!(${shown})`), 'guest cast button')
  check(true, 'a guest in Chrome gets the cast button')
  await evaluate(near, `window.fakeCast.pick = null`)
  await openMenu(near); await new Promise(resolve => setTimeout(resolve, 400))
  check(!await localPaused(near) && await evaluate(near, `!${castStore}.device && !${castStore}.notice && !${castStore}.connecting`), 'closing Chrome\'s list without a choice changes nothing')
  await evaluate(near, `window.fakeCast.pick = 'Kitchen TV'; ${player}.shuffle = false; ${player}.seek(50)`)
  const nearSong = await nearId()
  await openMenu(near)
  await poll(() => evaluate(near, `${castStore}.view?.state === 'playing'`), 'Chrome cast start')
  const taken = await tvHere('device.loads[0]')
  check(taken.url === `https://music.micstec.com/tv-lyrics/link.${nearSong}.mp4?v=test` && taken.type === 'video/mp4', 'a device with a screen gets the song with its lyrics')
  check(taken.currentTime >= 48 && taken.currentTime < 55, 'the picked device takes over the song where the page was')
  check(await localPaused(near) && await evaluate(near, `document.body.innerText.includes('Playing on Kitchen TV')`), 'the page falls silent and names the device')
  await evaluate(near, `${player}.togglePlay()`)
  await poll(() => tvHere(`device.state === 'PAUSED'`), 'pause')
  await evaluate(near, `${player}.togglePlay()`); await evaluate(near, `${player}.seek(120)`)
  await poll(() => tvHere(`device.state === 'PLAYING' && device.time >= 120`), 'resume and seek')
  check(Math.abs(await evaluate(near, `${player}.playbackPosition()`) - 120) < 3, 'pause, resume and seek reach the device')
  const following = await tvHere('songs()[device.at + 1]')
  await evaluate(near, `window.fakeCast.finish()`)
  await poll(async () => await nearId() === following, 'next song')
  check(await evaluate(near, `${player}.isPlaying`), 'the page follows the device to the next song')
  await cdp('Page.navigate', { url: origin + '/' }, near)
  await poll(() => evaluate(near, `!!document.querySelector('#app')?.__vue_app__ && ${castStore}?.view?.state === 'playing'`), 'found again')
  check(await nearId() === following && await localPaused(near) && await tvHere('device.loads.length') === 1, 'a reloaded page finds its cast and does not disturb it')
  await openMenu(near)
  check(await evaluate(near, `[...document.querySelectorAll('[role=menuitem]')].filter(item => item.offsetParent).map(item => item.dataset.castDevice || 'here').join()`) === 'here,chrome', 'a guest\'s menu has no devices at home')
  await shoot(near, 'chrome-guest-menu')
  await evaluate(near, `[...document.querySelectorAll('[role=menuitem]')].find(item => item.offsetParent && item.textContent.includes('This device')).click()`)
  await poll(async () => await tvHere('device.session === null') && !await localPaused(near), 'back to the page')
  check(await nearId() === following, 'the music comes back to the page')
  check(guestAsked === 0, 'a guest never asks the server to cast')

  const both = await openTab('admin', { width: 375, height: 760, mobile: true, language: 'zh', chromeCast: true })
  await poll(() => evaluate(both, `${castStore}.chromeReady && !!(${shown})`), 'admin button')
  await openMenu(both); await poll(() => evaluate(both, `!!${pick('Test TV')} && !!${pick('chrome')}`), 'both kinds')
  check(await evaluate(both, `${pick('chrome')}.innerText.includes('附近的设备')`), 'an admin chooses between the devices at home and Chrome\'s list')
  await shoot(both, 'chrome-admin-phone')
  await evaluate(both, `${pick('Test TV')}.click()`); await poll(() => evaluate(both, `${castStore}.view?.state === 'playing'`), 'remote cast')
  await openMenu(both); await evaluate(both, `${pick('chrome')}.click()`)
  await poll(() => evaluate(both, `${castStore}.device?.id === 'chrome' && ${castStore}.view?.state === 'playing'`), 'moved to Chrome')
  check(!tv.app && await localPaused(both), 'moving from the server\'s cast to Chrome\'s leaves one device playing')
  await openMenu(both); await poll(() => evaluate(both, `!!${pick('Test TV')} && !${pick('Test TV')}.disabled`), 'menu'); await evaluate(both, `${pick('Test TV')}.click()`)
  await poll(() => evaluate(both, `${castStore}.device?.id === 'tv' && ${castStore}.view?.state === 'playing'`), 'moved back')
  check(await evaluate(both, `window.fakeCast.device.session === null`) && await localPaused(both), 'and so does moving back')
  assert.deepEqual(errors, [], 'no page errors')
  console.log(`${passed} checks passed`)
} finally {
  cast?.close(); socket?.close(); server?.close(); server?.closeAllConnections()
  if (chrome) { chrome.kill(); await once(chrome, 'exit').catch(() => {}) }
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
