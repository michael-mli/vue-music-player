import { test } from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { execFileSync } from 'node:child_process'
import express from 'express'
import { connect, createFrameReader, decode, encode, NS, PLATFORM } from './cast-protocol.js'
import { hostAddresses, parseAnswer, searchDevices } from './cast-discovery.js'
import { CastPlayer } from './cast-player.js'
import { registerCastRoutes } from './cast-routes.js'
import { createTvLyrics, startingPoint } from './tv-lyrics.js'
import { FakeDevice } from './cast-fake-device.js'

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const song = (id, extra = {}) => ({ id, title: `Song ${id}`, artist: '', ...extra })
const songs = (...ids) => ids.map(id => song(id))

function setup(t, { screen = false } = {}) {
  const fake = new FakeDevice(), clock = { value: 10_000_000 } // a server that has been up for hours
  const player = new CastPlayer({ id: 'tv', name: 'TV', address: '127.0.0.1', port: 1, video: screen }, {
    connect: fake.connect, now: () => clock.value, log: () => {}, timing: { tick: 2 ** 30 },
    describe: ({ id, title, artist }, karaoke, video) => ({ url: `http://m/link.${id}${karaoke && id % 2 ? '.instrumental' : ''}.${video ? 'mp4' : 'mp3'}`, video: video ? 4 : undefined, poster: `http://m/${id}.jpg`, title, artist }),
  })
  t.after(() => player.close())
  /** Let seconds pass, with the player's own clock work each second. */
  const pass = async seconds => {
    for (let i = 0; i < seconds; i++) {
      clock.value += 1000
      if (fake.media?.playerState === 'PLAYING') fake.media.currentTime += 1
      player.tick(); await settle()
    }
  }
  const play = async (first, upcoming, options = {}) => {
    const view = await player.play({ song: first, start: 0, autoplay: true, karaoke: false, sleep: 0, upcoming, shuffle: false, repeat: 'none', ...options })
    await settle()
    return view
  }
  return { fake, player, pass, play, clock }
}

test('messages survive framing, split chunks and unreadable frames', () => {
  const message = { source: 'a', destination: 'b', namespace: NS.media, payload: { type: 'LOAD', title: '朋友'.repeat(100), n: 300 } }
  const frame = encode(message)
  assert.deepEqual(decode(frame.subarray(4)), message)
  const got = [], read = createFrameReader(item => got.push(item))
  const stream = Buffer.concat([frame, Buffer.from([0, 0, 0, 2, 0xff, 0xff]), frame])
  for (const byte of stream) read(Buffer.from([byte]))
  assert.equal(got.length, 2)
  assert.deepEqual(got[1], message)
  assert.throws(() => read(Buffer.from([0x7f, 0, 0, 0])), /too large/)
})

test('a connection works over TLS with a self-signed certificate, and reports its loss', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-tls-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/key`, '-out', `${dir}/cert`, '-days', '1', '-subj', '/CN=cast'], { stdio: 'ignore' })
  const server = tls.createServer({ key: fs.readFileSync(`${dir}/key`), cert: fs.readFileSync(`${dir}/cert`) }, socket => {
    socket.on('error', () => {})
    socket.on('data', createFrameReader(({ payload }) => {
      if (payload.type === 'BYE') socket.destroy()
      else socket.write(encode({ source: 'receiver-0', destination: '*', namespace: NS.receiver, payload: { echo: payload } }))
    }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  let heard, lost
  const answer = new Promise(resolve => { heard = resolve }), closed = new Promise(resolve => { lost = resolve })
  const connection = await connect({ address: '127.0.0.1', port, onMessage: heard, onClose: lost })
  const send = payload => connection.send({ source: 's', destination: 'receiver-0', namespace: NS.receiver, payload })
  send({ type: 'HI' })
  assert.deepEqual((await answer).payload, { echo: { type: 'HI' } })
  send({ type: 'BYE' })
  await closed
  server.close()
  await assert.rejects(connect({ address: '127.0.0.1', port: 1, onMessage() {}, onClose() {} }), /unreachable/)
})

test('discovery asks private networks only and tells speakers from screens', async t => {
  assert.equal(hostAddresses('192.168.0.0/24').length, 254)
  assert.deepEqual(hostAddresses('192.168.5.7, 10.0.0.8/30'), ['192.168.5.7', '10.0.0.9', '10.0.0.10'])
  assert.deepEqual(hostAddresses('8.8.8.0/24, 192.168.0.0/8, nonsense, '), [])
  const txt = entries => Buffer.concat(entries.map(entry => Buffer.concat([Buffer.from([Buffer.byteLength(entry)]), Buffer.from(entry)])))
  const record = (type, body) => {
    const head = Buffer.alloc(12); head.writeUInt16BE(0xc00c, 0); head.writeUInt16BE(type, 2); head.writeUInt16BE(1, 4); head.writeUInt16BE(body.length, 10)
    return Buffer.concat([head, body])
  }
  const answer = ca => Buffer.concat([Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0]),
    record(16, txt(['id=ABCDEF0123456789', 'fn=客厅 TV', 'md=Chromecast', `ca=${ca}`])), record(33, Buffer.from([0, 0, 0, 0, 0x1f, 0x49, 0]))])
  assert.deepEqual(parseAnswer(answer(463365), '192.168.0.9'),
    { id: 'abcdef0123456789', address: '192.168.0.9', port: 8009, name: '客厅 TV', model: 'Chromecast', video: true })
  assert.equal(parseAnswer(answer(4), '192.168.0.9').video, false)
  assert.equal(parseAnswer(Buffer.from('garbage that is not dns'), '192.168.0.9'), null)
  const quiet = dgram.createSocket('udp4')
  await new Promise(resolve => quiet.bind(0, '127.0.0.1', resolve))
  t.after(() => quiet.close())
  assert.deepEqual(await searchDevices({ networks: '', wait: 20, port: quiet.address().port }), [])
})

test('songs follow each other with no page involved, and the cast ends after the last', async t => {
  const { fake, player, play } = setup(t)
  await play(song(1), songs(2, 3), { start: 42 })
  assert.equal(fake.loads[0].currentTime, 42)
  assert.equal(fake.loads[0].media.contentType, 'audio/mpeg')
  assert.equal(player.view().state, 'playing')
  assert.equal(player.view().duration, 200)
  fake.finish(); await settle()
  assert.equal(player.view().song.id, 2)
  assert.equal(player.view().state, 'playing') // the old song's INTERRUPTED and media-less updates do not end it
  fake.finish(); await settle()
  fake.finish(); await settle()
  assert.deepEqual(fake.loads.map(load => Number(load.media.contentId.match(/\d+/)[0])), [1, 2, 3])
  assert.equal(player.view().state, 'ended')
  assert.equal(player.view().reason, 'finished')
})

test('a loop plays the whole cycle again, requested songs only once', async t => {
  const { fake, play } = setup(t)
  await play(song(1), [song(9, { once: true }), ...songs(2, 3)], { repeat: 'all' })
  for (let i = 0; i < 6; i++) { fake.finish(); await settle() }
  assert.deepEqual(fake.loads.map(load => Number(load.media.contentId.match(/\d+/)[0])), [1, 9, 2, 3, 1, 2, 3])
})

test('repeat one repeats, but a requested song goes first and next still moves on', async t => {
  const { fake, player, play } = setup(t)
  await play(song(1), songs(2), { repeat: 'one' })
  fake.finish(); await settle()
  assert.equal(fake.last, 1)
  player.reorder({ upcoming: [song(7, { once: true }), song(2)], shuffle: false, repeat: 'one' })
  assert.deepEqual(player.view().requested, [7])
  fake.finish(); await settle()
  assert.equal(fake.last, 7)
  player.next(); await settle()
  assert.equal(fake.last, 2)
  assert.throws(() => player.next(), /no_next/)
  player.previous(); await settle()
  assert.equal(fake.last, 7)
  player.next(); await settle()
  assert.equal(fake.last, 2)
})

test('pause, resume, seek and volume reach the device; before the song is there they shape its load', async t => {
  const { fake, player, play, pass } = setup(t)
  fake.holdLoads = true
  await play(song(1), [])
  assert.equal(player.view().state, 'loading')
  await player.seek(30); await player.setPaused(true)
  assert.equal(player.view().paused, true)
  assert.deepEqual([fake.loads.at(-1).currentTime, fake.loads.at(-1).autoplay], [30, false])
  fake.answerLoad(); await settle()
  assert.equal(player.view().state, 'paused')
  await player.setPaused(false)
  await player.seek(100)
  await pass(3)
  assert.equal(player.view().time, 103)
  await player.setVolume({ level: 0.2 })
  assert.deepEqual(player.view().volume, { level: 0.2, muted: false, fixed: false })
})

test('karaoke swaps the recording in place, and leaves songs without one alone', async t => {
  const { fake, player, play, pass } = setup(t)
  await play(song(1), songs(2))
  await pass(20)
  player.setKaraoke(true); await settle()
  assert.match(fake.loads.at(-1).media.contentId, /link\.1\.instrumental/)
  assert.equal(fake.loads.at(-1).currentTime, 20)
  player.next(); await settle()
  const before = fake.loads.length
  player.setKaraoke(false); await settle()
  assert.equal(fake.loads.length, before)
  player.reorder({ upcoming: songs(3), shuffle: true, repeat: 'none', karaoke: true }); await settle()
  assert.equal(fake.loads.length, before) // takes effect with the next song
  player.next(); await settle()
  assert.match(fake.loads.at(-1).media.contentId, /link\.3\.instrumental/)
})

test('a screen gets the lyric video, and the music alone when that fails', async t => {
  const { fake, player, play, pass } = setup(t, { screen: true })
  await play(song(1, { artist: 'Singer' }), songs(2, 3))
  const { contentId, contentType, metadata } = fake.loads[0].media
  assert.deepEqual([contentId, contentType, metadata.metadataType, metadata.title, metadata.subtitle], ['http://m/link.1.mp4', 'video/mp4', 0, 'Song 1', 'Singer'])
  await pass(23)
  player.setKaraoke(true); await settle() // just after a key frame, as the device would take long to start elsewhere
  assert.deepEqual([fake.loads.at(-1).media.contentId, fake.loads.at(-1).currentTime], ['http://m/link.1.instrumental.mp4', 20.1])
  await player.seek(50); await settle()
  assert.equal(fake.seen.findLast(message => message.type === 'SEEK').currentTime, 48.1)
  assert.deepEqual([startingPoint(3, 4), startingPoint(0, 4), startingPoint(8, 4), startingPoint(7.5)], [0, 0, 8.1, 7.5])
  fake.refuse.add('http://m/link.2.mp4') // cannot be loaded
  fake.finish(); await settle()
  assert.deepEqual(fake.loads.slice(-2).map(load => load.media.contentId), ['http://m/link.2.mp4', 'http://m/link.2.mp3'])
  assert.equal(fake.loads.at(-1).media.contentType, 'audio/mpeg')
  assert.deepEqual([player.view().song.id, player.view().state], [2, 'playing'])
  fake.finish(); await settle()
  assert.equal(fake.loads.at(-1).media.contentId, 'http://m/link.3.instrumental.mp4')
  await pass(30)
  fake.update({ playerState: 'IDLE', idleReason: 'ERROR' }); await settle() // breaks off half way
  assert.deepEqual([fake.loads.at(-1).media.contentId, fake.loads.at(-1).currentTime], ['http://m/link.3.instrumental.mp3', 30])
  fake.refuse.add('http://m/link.4.mp4'); fake.refuse.add('http://m/link.4.mp3')
  await play(song(4), [])
  assert.equal(player.view().state, 'failed')
})

test('the list of lyric videos is read again when it changes, and is not needed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-lyrics-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const find = createTvLyrics(root), video = (id, karaoke) => find(id, karaoke)?.path ?? null, file = path.join(root, 'tv-lyrics/manifest.json')
  assert.equal(video(1, false), null)
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify({ step: 4, songs: { 1: 'aa', 2: 'bb' }, karaoke: { 1: 'cc' } }))
  assert.deepEqual([video(1, false), video(1, true), video(2, true), video(3, false)], ['/tv-lyrics/link.1.mp4?v=aa', '/tv-lyrics/link.1.karaoke.mp4?v=cc', null, null])
  assert.equal(find(1, false).step, 4)
  fs.writeFileSync(file, JSON.stringify({ songs: { 1: 'new' }, karaoke: {} })); fs.utimesSync(file, 1, 1)
  assert.deepEqual([video(1, false), video(2, false)], ['/tv-lyrics/link.1.mp4?v=new', null])
  fs.writeFileSync(file, 'broken'); fs.utimesSync(file, 2, 2)
  assert.equal(video(1, false), null)
})

test('the sleep timer counts only while music plays, then stops the device', async t => {
  const { fake, player, play, pass } = setup(t)
  await play(song(1), songs(2), { sleep: 10 })
  await pass(4)
  await player.setPaused(true); await pass(30)
  assert.equal(player.view().sleep, 6)
  await player.setPaused(false); await pass(7)
  assert.equal(player.view().reason, 'sleep')
  assert.ok(fake.seen.some(message => message.type === 'STOP'))
})

test('unplayable songs are skipped, but not forever', async t => {
  const { fake, player, play } = setup(t)
  fake.refuse.add('http://m/link.2.mp3')
  await play(song(1), songs(2, 3))
  fake.finish(); await settle()
  assert.equal(player.view().song.id, 3)
  assert.equal(player.view().state, 'playing')
  for (let id = 4; id < 20; id++) fake.refuse.add(`http://m/link.${id}.mp3`)
  await play(song(4), songs(5, 6, 7, 8, 9, 10, 11))
  assert.equal(player.view().state, 'failed')
  assert.equal(player.view().song.id, 8)
})

test('a device that never answers a load, or stays idle, does not hang the cast', async t => {
  const { fake, player, play, pass } = setup(t)
  fake.holdLoads = true
  await play(song(1), songs(2))
  await pass(21)
  assert.equal(player.view().song.id, 2)
  fake.answerLoad(); await settle()
  fake.update({ playerState: 'IDLE', idleReason: undefined }); await settle()
  assert.equal(player.view().state, 'playing') // between songs a Chromecast idles for a moment
  await pass(12)
  assert.equal(player.view().state, 'failed')
})

test('another sender or app taking the device ends the cast, and its music is left alone', async t => {
  const { fake, player, play, pass } = setup(t)
  await play(song(1), songs(2))
  fake.media = { mediaSessionId: fake.session, playerState: 'PLAYING', currentTime: 5 }
  fake.update({ mediaSessionId: fake.session - 1, playerState: 'IDLE', idleReason: 'INTERRUPTED' }); await settle()
  assert.equal(player.view().state, 'playing') // late news about an earlier song
  fake.update({ mediaSessionId: 99, playerState: 'PLAYING', idleReason: undefined }); await settle()
  assert.equal(player.view().state, 'ended')
  player.stop()
  assert.ok(!fake.seen.some(message => message.type === 'STOP'))
  await pass(300)
  assert.ok(!fake.left) // leaving would stop the other sender's music
  await play(song(3), [])
  assert.equal(player.view().state, 'playing')
  fake.app = { appId: 'YouTube', sessionId: 'other', transportId: 'web-9' }; fake.receiver(); await settle()
  assert.equal(player.view().state, 'ended')
  await pass(121)
  assert.ok(fake.left)
  assert.equal(player.view(), null)
})

test('a device that takes its time to wake is not given up on', async t => {
  const { fake, player, pass } = setup(t)
  const start = () => player.play({ song: song(1), start: 0, autoplay: true, karaoke: false, sleep: 0, upcoming: [], shuffle: false, repeat: 'none' })
  for (let round = 0; round < 2; round++) { // the second time, long after the first cast ended
    fake.holdLaunch = true
    const started = start()
    await settle(); await pass(8)
    fake.launched(); await started; await settle()
    assert.equal(player.view().state, 'playing')
    player.stop(); await pass(100)
  }
  await pass(30)
  assert.ok(fake.left)
})

test('an error in the clock work drops the cast, not the server', async t => {
  const { fake, player, play, clock } = setup(t)
  await play(song(1), songs(2))
  player.describe = () => { throw new Error('database is locked') }
  fake.holdLoads = true; fake.update({ playerState: 'IDLE', idleReason: undefined }); await settle()
  clock.value += 11000; player.heardAt = clock.value
  player.tick()
  assert.equal(player.view().state, 'lost')
})

test('a lost connection ends the cast and the next play reconnects', async t => {
  const { fake, player, play, clock } = setup(t)
  await play(song(1), songs(2))
  fake.drop()
  assert.equal(player.view().state, 'lost')
  await assert.rejects(player.setPaused(true), /not_playing/)
  await play(song(2), [])
  assert.equal(fake.connections, 2)
  assert.equal(player.view().state, 'playing')
  clock.value += 31000; player.tick()
  assert.equal(player.view().state, 'lost')
  clock.value += 121000
  assert.equal(player.view(), null)
})

test('playing again on the same cast keeps its history', async t => {
  const { fake, player, play } = setup(t)
  await play(song(1), songs(2), { sleep: 600 })
  await play(song(5), songs(6), { sleep: undefined })
  assert.equal(player.view().sleep, 600)
  assert.equal(fake.seen.filter(message => message.type === 'LAUNCH').length, 1)
  player.previous(); await settle()
  assert.equal(fake.last, 1)
})

test('the API is for admins, checks its input and builds the links itself', async t => {
  const fake = new FakeDevice()
  const app = express()
  app.use(express.json())
  const cast = registerCastRoutes(app, {
    authMiddleware: (req, res, next) => (req.headers.authorization ? next() : res.status(401).json({})),
    requireAdmin: (req, res, next) => (req.headers.authorization === 'admin' ? next() : res.status(403).json({})),
    networks: '', mediaBaseUrl: 'https://music.example/', isKaraokeSong: id => id === 5, isImportedSong: id => id === 7,
    lyricVideo: (id, karaoke) => (id === 8 ? { path: `/tv-lyrics/link.8${karaoke ? '.karaoke' : ''}.mp4?v=1`, step: 4 } : null),
    coverQuery: id => (id === 8 ? '?v=2' : ''),
    search: async () => [{ id: 'tv', name: 'TV', model: 'Chromecast', video: true, address: '192.168.0.9', port: 8009 }],
    createPlayer: (device, options) => new CastPlayer(device, { ...options, connect: fake.connect, log: () => {} }),
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => { cast.close(); server.close(); server.closeAllConnections() })
  const call = async (route, body, who = 'admin') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cast${route}`, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(who ? { authorization: who } : {}) },
      body: body && JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  const order = { upcoming: [{ id: 7, title: 'Imported' }, { id: 8, title: 'Plain' }], shuffle: false, repeat: 'none' }
  const request = { song: { id: 5, title: 'Sing' }, karaoke: true, ...order }
  for (const [who, status] of [[null, 401], ['guest', 403]]) {
    assert.equal((await call('', undefined, who)).status, status)
    assert.equal((await call('/tv', undefined, who)).status, status)
    assert.equal((await call('/tv/play', request, who)).status, status)
  }
  assert.equal(fake.connections, 0)
  const listed = (await call('')).body.data
  assert.deepEqual(listed, [{ id: 'tv', name: 'TV', model: 'Chromecast', video: true, playing: null }]) // no address
  assert.equal((await call('/other/play', request)).status, 404)
  for (const bad of [{ ...request, song: { id: '5/../x' } }, { ...request, start: -1 }, { ...request, upcoming: new Array(501).fill({ id: 1 }) }, { ...request, karaoke: 'yes' }, { ...request, repeat: 'twice' }]) {
    assert.equal((await call('/tv/play', bad)).status, 400)
  }
  assert.equal((await call('/tv/constructor', {})).status, 400)
  assert.equal((await call('/tv/pause', {})).status, 409)
  assert.equal((await call('/tv/play', request)).status, 200)
  for (let i = 0; i < 2; i++) assert.equal((await call('/tv/next', {})).status, 200)
  assert.deepEqual(fake.loads.map(load => load.media.contentId), [
    'https://music.example/karaoke/link.5.instrumental.mp3',
    'https://music.example/api/dig/files/link.7.mp3',
    'https://music.example/tv-lyrics/link.8.mp4?v=1', // no instrumental: the original, with its lyrics
  ])
  assert.deepEqual(fake.loads.map(load => load.media.metadata.images[0].url), [
    'https://music.example/data/poster/link.5.jpg',
    'https://music.example/api/dig/poster/7',
    'https://music.example/data/poster/link.8.jpg?v=2', // a replaced cover
  ])
  const view = (await call('/tv')).body.data
  assert.equal(view.song.title, 'Plain')
  assert.equal((await call('/tv/stop', {})).body.data.state, 'ended')
})
