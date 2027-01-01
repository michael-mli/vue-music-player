import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import ts from 'typescript'
import { installFakeCast } from './chrome-cast-fake-sdk.mjs'

const source = await fs.readFile(new URL('../src/services/chromeCast.ts', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
const { createChromeCast } = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const song = (id, extra = {}) => ({ id, title: `Song ${id}`, artist: '', ...extra })
const songs = (from, count) => Array.from({ length: count }, (_, i) => song(from + i))

function createStorage() {
  const items = new Map()
  return { getItem: key => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value) }, removeItem: key => { items.delete(key) } }
}
function createLocks() {
  let held = null
  return { request(_, options, work) {
    if (held && options.ifAvailable) return Promise.resolve(work(null))
    held?.(new Error('stolen'))
    return new Promise((resolve, reject) => {
      const mine = held = error => { if (held === mine) held = null; if (error) reject(error) }
      Promise.resolve(work({})).then(() => { mine(); resolve() })
    })
  } }
}

/** A page in Chrome. Pages given the same storage and locks are tabs of one browser. */
async function openPage(t, { storage = createStorage(), locks = createLocks(), userAgent = 'Chrome/145.0', videos = [], ...options } = {}) {
  const window = {}, calls = { changed: 0, started: 0 }, scripts = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent, locks } })
  globalThis.localStorage = storage
  globalThis.window = window
  globalThis.document = { createElement: () => ({}), head: { append(script) { scripts.push(script.src); installFakeCast(window, storage) } } }
  const cast = createChromeCast({
    describe: ({ id }, karaoke, screen) => {
      const video = screen && videos.includes(id) ? 4 : undefined
      return { url: `https://music.test/link.${id}${karaoke && id !== 999 ? '.instrumental' : ''}.${video ? 'mp4' : 'mp3'}`, video, poster: `https://music.test/${id}.jpg` }
    },
    changed: () => { calls.changed++ }, started: () => { calls.started++ }, tickTime: 20, replyTime: 120, ...options,
  })
  t.after(() => cast.release())
  const view = async () => (await cast.view('')).data
  return { cast, view, calls, scripts, storage, locks, window, get tv() { return window.fakeCast }, send: (action, body) => cast.send('', action, body),
    async play(body = {}) {
      await cast.load(); await cast.connect()
      await cast.send('', 'play', { song: song(1), start: 42, sleep: 0, upcoming: songs(2, 60), shuffle: false, repeat: 'none', karaoke: false, ...body })
    } }
}

test('only Chrome loads the SDK', async t => {
  const page = await openPage(t, { userAgent: 'Mozilla/5.0 (iPhone) CriOS/145.0 Safari' })
  assert.equal(await page.cast.load(), false)
  assert.deepEqual(page.scripts, [])
  const chrome = await openPage(t)
  assert.equal(await chrome.cast.load(), true)
})

test('the device takes over where the page was, with a queue to play on by itself', async t => {
  const page = await openPage(t)
  await page.play({ upcoming: [song(90, { once: true }), ...songs(2, 60)] })
  assert.deepEqual(page.tv.device.loads, [{ url: 'https://music.test/link.1.mp3', type: 'audio/mpeg', currentTime: 42, autoplay: true, startIndex: 0, count: 31 }])
  const view = await page.view()
  assert.deepEqual([view.song.id, view.state, view.paused, Math.floor(view.time), view.duration, view.hasNext, view.hasPrevious, view.requested], [1, 'playing', false, 42, 200, true, false, [90]])
})

test('a device with a screen gets the songs with a lyric video as video, a speaker only music', async t => {
  const page = await openPage(t, { videos: [1, 3] })
  await page.play({ song: song(1, { artist: 'Singer' }) })
  const sent = () => page.tv.device.entries.slice(0, 3).map(({ media }) => [media.contentId, media.contentType, media.metadata.title, media.metadata.subtitle ?? null, media.metadata.artist ?? null])
  assert.deepEqual(sent(), [
    ['https://music.test/link.1.mp4', 'video/mp4', 'Song 1', 'Singer', null],
    ['https://music.test/link.2.mp3', 'audio/mpeg', 'Song 2', null, null],
    ['https://music.test/link.3.mp4', 'video/mp4', 'Song 3', null, null],
  ])
  assert.equal(page.tv.device.loads[0].currentTime, 40.1) // asked for 42: just after a key frame, as the device would take long to start elsewhere
  await page.send('seek', { time: 99 })
  assert.equal(Math.round((await page.view()).time), 96)
  page.tv.finish(); await sleep(60)
  assert.equal((await page.view()).song.id, 2)
  page.tv.finish(); await sleep(60)
  await page.send('karaoke', { karaoke: true })
  assert.equal(page.tv.device.loads.at(-1).url, 'https://music.test/link.3.instrumental.mp4')
  await page.send('stop')

  const speaker = await openPage(t, { videos: [1, 3] })
  await speaker.cast.load()
  speaker.tv.capabilities = ['audio_out']
  await speaker.play()
  assert.ok(speaker.tv.device.entries.every(({ media }) => media.contentType === 'audio/mpeg' && media.contentId.endsWith('.mp3')))
})

test('the page follows the device to the next song and keeps its queue filled', async t => {
  const page = await openPage(t)
  await page.play()
  for (let i = 0; i < 17; i++) { page.tv.finish(); await sleep(15) }
  await sleep(40)
  const view = await page.view()
  assert.equal(view.song.id, 18)
  assert.deepEqual(page.tv.songs(), songs(1, 47).map(({ id }) => id))
  assert.equal(page.tv.device.loads.length, 1)
})

test('repeat all and shuffle start over; repeat one lets a requested song in first', async t => {
  const page = await openPage(t)
  await page.play({ upcoming: songs(2, 2), repeat: 'all' })
  assert.deepEqual(page.tv.songs().slice(0, 8), [1, 2, 3, 1, 2, 3, 1, 2])
  await page.send('order', { upcoming: songs(2, 2), shuffle: false, repeat: 'one', karaoke: false })
  assert.equal(page.tv.device.repeat, 'REPEAT_SINGLE')
  await page.send('order', { upcoming: [song(50, { once: true }), ...songs(2, 2)], shuffle: false, repeat: 'one', karaoke: false })
  assert.equal(page.tv.device.repeat, 'REPEAT_OFF')
  page.tv.finish(); await sleep(40)
  assert.deepEqual([(await page.view()).song.id, page.tv.device.repeat], [50, 'REPEAT_SINGLE'])
})

test('a new order replaces what follows without touching the current song', async t => {
  const page = await openPage(t)
  await page.play()
  await page.send('order', { upcoming: [song(70), song(71)], shuffle: false, repeat: 'none', karaoke: false })
  assert.deepEqual(page.tv.songs(), [1, 70, 71])
  await page.send('next')
  assert.equal((await page.view()).song.id, 70)
  await page.send('previous')
  assert.equal((await page.view()).song.id, 1)
  await assert.rejects(page.send('previous'), { code: 'no_previous' })
  assert.equal(page.tv.device.loads.length, 1)
})

test('when the device numbers its queue differently, the order still changes, from a fresh queue', async t => {
  const page = await openPage(t)
  await page.play()
  for (const entry of page.tv.device.entries.slice(1)) entry.itemId += 100
  await page.send('order', { upcoming: [song(70)], shuffle: false, repeat: 'none', karaoke: false })
  assert.deepEqual(page.tv.songs(), [1, 70])
  assert.ok(page.tv.device.loads[1].currentTime >= 42)
  for (const entry of page.tv.device.entries.slice(1)) entry.itemId += 100
  page.tv.finish(); await sleep(40)
  assert.equal((await page.view()).song.id, 70)
})

test('karaoke swaps the song at the same place, paused if it was, and keeps the songs before it', async t => {
  const page = await openPage(t)
  await page.play()
  await page.send('next'); await page.send('seek', { time: 80 }); await page.send('pause')
  await page.send('karaoke', { karaoke: true })
  const load = page.tv.device.loads[1]
  assert.deepEqual([load.url, Math.floor(load.currentTime), load.autoplay, load.startIndex], ['https://music.test/link.2.instrumental.mp3', 80, false, 1])
  const view = await page.view()
  assert.deepEqual([view.karaoke, view.paused, view.hasPrevious, view.song.id], [true, true, true, 2])
  assert.deepEqual(page.tv.songs().slice(0, 4), [1, 2, 3, 4])
})

test('after the last song the cast is over and the device is let go', async t => {
  const page = await openPage(t)
  await page.play({ upcoming: [] })
  await assert.rejects(page.send('next'), { code: 'no_next' })
  page.tv.finish(); await sleep(80)
  const view = await page.view()
  assert.deepEqual([view.state, view.reason], ['ended', 'finished'])
  assert.equal(page.tv.context.getCurrentSession(), null)
})

test('someone else\'s music is left alone', async t => {
  const page = await openPage(t)
  await page.play()
  page.tv.intrude(); await sleep(40)
  assert.equal((await page.view()).state, 'ended')
  assert.ok(page.tv.context.getCurrentSession())
  await assert.rejects(page.send('pause'), { code: 'not_playing' })
})

test('the sleep timer stops the device, and bounds the queue in case the page is gone by then', async t => {
  const page = await openPage(t)
  await page.play({ sleep: 1800 })
  assert.equal(page.tv.device.entries.length, 1 + 9) // about half an hour
  await page.send('sleep', { sleep: 0 })
  assert.equal(page.tv.device.entries.length, 31)
  assert.deepEqual(page.tv.songs().slice(0, 12), songs(1, 12).map(({ id }) => id))
  await page.send('sleep', { sleep: 0.05 }); await sleep(120)
  assert.deepEqual([(await page.view()).reason, page.tv.device.session], ['sleep', null])
})

test('a reopened page finds its cast and can still change what follows', async t => {
  const page = await openPage(t)
  await page.play({ shuffle: true, karaoke: true })
  page.cast.release()
  page.tv.finish()
  const again = await openPage(t, page), found = await again.cast.resume()
  assert.deepEqual([found.name, found.playing.song.id, found.playing.shuffle, found.playing.karaoke], ['Kitchen TV', 2, true, true])
  await again.send('order', { upcoming: [song(70)], shuffle: false, repeat: 'none', karaoke: true })
  assert.deepEqual(again.tv.songs(), [1, 2, 70])
  assert.equal(again.tv.device.loads.length, 1)
})

test('a second tab leaves the cast to the first, until it is asked to take it', async t => {
  const first = await openPage(t)
  await first.play()
  const second = await openPage(t, first)
  assert.equal(await second.cast.resume(), null)
  const { playing } = await second.cast.connect()
  assert.equal(playing.song.id, 1); await sleep(10)
  assert.equal((await first.view()).reason, 'moved')
  assert.ok(second.tv.device.session)
})

test('closing Chrome\'s list is not an error to report, and Chrome\'s own menu can start a cast', async t => {
  const page = await openPage(t)
  await page.cast.load()
  page.tv.pick = null
  await assert.rejects(page.cast.connect(), { code: 'cancel' })
  page.tv.pick = 'Kitchen TV'
  await page.tv.context.requestSession()
  assert.equal(page.calls.started, 1)
})
