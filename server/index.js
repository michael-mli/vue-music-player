// Karaoke backend — Phase 1: Google Sign-In + roles + JWT sessions.
// nginx proxies /api → this service. Admin ingest + user management land in later phases.
import dotenv from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cors from 'cors'
import jwt from 'jsonwebtoken'
import { execFile, spawn } from 'node:child_process'
import { OAuth2Client } from 'google-auth-library'
import { initDb } from './db.js'
import { createDigProvider } from './dig-provider.js'
import { createDigLibrary } from './dig-library.js'
import { registerDigRoutes } from './dig-routes.js'
import { registerKtvRoutes } from './ktv-routes.js'
import { ktvFeaturesFromEnv } from './ktv-features.js'
import { createKtvAssets } from './ktv-assets.js'
import { createKtvMetrics, registerKtvHealthRoute } from './ktv-observability.js'
import { createDigIngestionWorker } from './dig-ingestion.js'
import { registerKaraokeGuideRoutes } from './karaoke-guide-routes.js'
import { registerCastRoutes } from './cast-routes.js'
import { createTvLyrics } from './tv-lyrics.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// override:true so a restart always reflects the current .env.server (pm2 may carry a
// stale env snapshot from an earlier start).
dotenv.config({ path: path.join(__dirname, '..', '.env.server'), override: true })

const {
  GOOGLE_CLIENT_ID,
  JWT_SECRET,
  PORT = '3101',
  ADMIN_EMAILS = '',
  DATA_DIR = '/var/www/html/others/music/_auth',
  SESSION_TTL_HOURS = '168',
  REPO_DIR = '/home/mli/others/vue-music-player',
  WEB_ROOT = '/var/www/html/others/music',
  GPU_POOL_PYTHON = '/home/mli/miniconda3/bin/python3',
} = process.env

const configOk = Boolean(GOOGLE_CLIENT_ID && JWT_SECRET)
if (!configOk) {
  console.warn('[auth] WARNING: GOOGLE_CLIENT_ID / JWT_SECRET missing — auth endpoints will 503 until .env.server is filled in')
}

const adminEmails = new Set(
  ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
)
const db = initDb(DATA_DIR)
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID)

const app = express()
// Bumped limit: profile avatars travel as small base64 data URLs (~≤150KB)
app.use(express.json({ limit: '300kb' }))
app.use(cors({ origin: true }))

const now = () => new Date().toISOString()

function requestIp(req) {
  const forwarded = req.headers['cf-connecting-ip']
    || req.headers['x-real-ip']
    || req.headers['x-forwarded-for']
    || req.socket.remoteAddress
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded
  if (!value) return null
  return String(value).split(',')[0].trim().replace(/^::ffff:/, '').slice(0, 64) || null
}

function requestUserAgent(req) {
  const value = req.headers['user-agent']
  if (!value) return null
  return String(Array.isArray(value) ? value[0] : value).trim().slice(0, 500) || null
}

// A session is recorded when an identity is created, signed in, or restored on
// app start. This is a useful usage count without pretending to be play duration.
function recordSession(userId, req, { login = false } = {}) {
  const timestamp = now()
  const params = [timestamp, requestIp(req), requestUserAgent(req)]
  if (login) {
    db.prepare(`
      UPDATE users
      SET last_login = ?, last_seen = ?, last_ip = ?, last_user_agent = ?,
          session_count = COALESCE(session_count, 0) + 1
      WHERE id = ?
    `).run(timestamp, ...params, userId)
  } else {
    db.prepare(`
      UPDATE users
      SET last_seen = ?, last_ip = ?, last_user_agent = ?,
          session_count = COALESCE(session_count, 0) + 1
      WHERE id = ?
    `).run(...params, userId)
  }
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId)
}

const publicUser = (u) => ({
  id: u.id, email: u.email, username: u.username, name: u.name, picture: u.picture,
  avatar: u.avatar, bio: u.bio, role: u.role, kind: u.kind,
})

// Guests get a long-lived token — it IS their identity; expiring it would orphan them.
function signToken(user) {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, {
    expiresIn: user.kind === 'guest' ? '3650d' : `${SESSION_TTL_HOURS}h`,
  })
}

// ─── Guest identities ────────────────────────────────────────────────────────
const GUEST_NAMES = [
  'Oliver', 'Emma', 'Liam', 'Sophia', 'Noah', 'Ava', 'Ethan', 'Mia', 'Lucas', 'Luna',
  'Mason', 'Chloe', 'Henry', 'Grace', 'Leo', 'Zoe', 'Jack', 'Lily', 'Owen', 'Ruby',
  'Felix', 'Ivy', 'Oscar', 'Nora', 'Max', 'Stella', 'Miles', 'Hazel', 'Jasper', 'Violet',
  'Hugo', 'Daisy', 'Arthur', 'Willow', 'Theo', 'Aurora', 'Finn', 'Penny', 'Reuben', 'Iris',
]

function generateUsername() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = GUEST_NAMES[Math.floor(Math.random() * GUEST_NAMES.length)]
    const candidate = attempt === 0 && Math.random() < 0.3
      ? base
      : `${base}${Math.floor(Math.random() * 900) + 100}`
    const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(candidate)
    if (!exists) return candidate
  }
  return `Guest${Date.now() % 1000000}`
}

// Light abuse guard on open guest creation: per-IP daily cap.
const guestHits = new Map()
function guestRateOk(ip) {
  const day = new Date().toISOString().slice(0, 10)
  const entry = guestHits.get(ip)
  if (!entry || entry.day !== day) { guestHits.set(ip, { day, count: 1 }); return true }
  entry.count++
  return entry.count <= 30
}

// Reads a Bearer token if present without rejecting the request.
function optionalAuth(req) {
  const h = req.headers.authorization || ''
  const t = h.startsWith('Bearer ') ? h.slice(7) : null
  if (!t) return null
  try { return jwt.verify(t, JWT_SECRET) } catch { return null }
}

function authMiddleware(req, res, next) {
  const h = req.headers.authorization || ''
  const token = h.startsWith('Bearer ') ? h.slice(7) : null
  if (!token) return res.status(401).json({ success: false, message: 'no token' })
  try {
    req.auth = jwt.verify(token, JWT_SECRET)
    next()
  } catch {
    return res.status(401).json({ success: false, message: 'invalid token' })
  }
}

function requireAdmin(req, res, next) {
  const current = req.auth
    ? db.prepare('SELECT role FROM users WHERE id = ?').get(req.auth.sub)
    : null
  if (req.auth?.role !== 'admin' || current?.role !== 'admin') {
    return res.status(403).json({ success: false, message: 'admin only' })
  }
  next()
}

const karaokeManifestPath = process.env.KARAOKE_MANIFEST_PATH || path.join(WEB_ROOT, 'karaoke', 'karaoke_manifest.json')
registerKaraokeGuideRoutes(app, { authMiddleware, clientIp: requestIp, resolveUser(token) {
  try {
    const claims = jwt.verify(token, JWT_SECRET)
    return db.prepare('SELECT username FROM users WHERE id = ?').get(claims.sub) || null
  } catch { return null }
} })
function isKaraokeSong(songId) {
  try {
    const manifest = JSON.parse(fs.readFileSync(karaokeManifestPath, 'utf8'))
    return Array.isArray(manifest.ids) && manifest.ids.includes(songId)
  } catch { return false }
}
const ktvMetrics = createKtvMetrics()
const ktvFeatures = ktvFeaturesFromEnv(process.env)
app.use('/api/ktv', ktvMetrics.middleware)
const ktvRealtime = registerKtvRoutes(app, {
  features: ktvFeatures,
  db, authMiddleware, secret: JWT_SECRET || 'unconfigured-development-secret',
  allowedOrigins: (process.env.KTV_ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean),
  hostGraceMs: Number(process.env.KTV_HOST_GRACE_MS || 30_000),
  timing: {
    prepareTimeoutMs: Number(process.env.KTV_PREPARE_TIMEOUT_MS || 30000),
    playbackLeadMs: Number(process.env.KTV_PLAYBACK_LEAD_MS || 2000),
    onlineLeadMs: Number(process.env.KTV_ONLINE_LEAD_MS || 6000),
    outputLeaseMs: Number(process.env.KTV_OUTPUT_LEASE_MS || 8000),
    outputMarginMs: Number(process.env.KTV_OUTPUT_MARGIN_MS || 500),
    pairingLifetimeMs: Number(process.env.KTV_PAIRING_LIFETIME_MS || 120000),
    ticketLifetimeMs: Number(process.env.KTV_TICKET_LIFETIME_MS || 30000),
    socketAuthTimeoutMs: Number(process.env.KTV_SOCKET_AUTH_TIMEOUT_MS || 5000),
  },
  media: ktvFeatures.media ? {
    apiKey: process.env.KTV_MEDIA_API_KEY, apiSecret: process.env.KTV_MEDIA_API_SECRET,
    controlSecret: process.env.KTV_MEDIA_CONTROL_SECRET,
    workerUrl: process.env.KTV_MEDIA_WORKER_URL || 'http://127.0.0.1:3103',
  } : undefined,
  policy: {
    members: Number(process.env.KTV_MAX_MEMBERS || 20),
    queue: Number(process.env.KTV_MAX_QUEUE || 100),
    singerRequests: Number(process.env.KTV_MAX_SINGER_REQUESTS || 3),
    deviceGrants: Number(process.env.KTV_MAX_DEVICE_GRANTS ?? 2),
    roomLifetimeMs: Number(process.env.KTV_ROOM_LIFETIME_MS || 12 * 60 * 60 * 1000),
    emptyRoomMs: Number(process.env.KTV_EMPTY_ROOM_MS || 30 * 60 * 1000),
    receiptRetentionMs: Number(process.env.KTV_RECEIPT_RETENTION_MS || 24 * 60 * 60 * 1000),
    historyRetentionMs: Number(process.env.KTV_HISTORY_RETENTION_MS || 7 * 24 * 60 * 60 * 1000),
    eventsPerRoom: Number(process.env.KTV_MAX_ROOM_EVENTS || 1000),
  },
  resolveAssets: createKtvAssets({
    musicRoot: process.env.MUSIC_DIR || path.join(WEB_ROOT, 'data'),
    karaokeRoot: path.dirname(karaokeManifestPath),
    importRoot: process.env.DIG_MUSIC_DIR || path.join(DATA_DIR, 'music'),
    syncedRoot: process.env.KTV_SYNCED_DIR || path.join(WEB_ROOT, 'synced'),
    lyricsRoot: process.env.KTV_LYRICS_DIR || path.join(process.env.MUSIC_DIR || path.join(WEB_ROOT, 'data'), 'lyrics'),
  }),
  isKaraokeSong,
})

registerKtvHealthRoute(app, { db, authMiddleware, requireAdmin, metrics: ktvMetrics, realtime: ktvRealtime })

const digLibrary = createDigLibrary({
  db,
  root: process.env.DIG_MUSIC_DIR || path.join(DATA_DIR, 'music'),
  legacyRoots: [process.env.MUSIC_DIR || path.join(WEB_ROOT, 'data'), WEB_ROOT],
  countPaths: [
    path.join(process.env.MUSIC_DIR || path.join(WEB_ROOT, 'data'), 'song_number.txt'),
    path.join(WEB_ROOT, 'song_number.txt'),
    path.join(process.env.DIG_MUSIC_DIR || path.join(DATA_DIR, 'music'), 'song_number.txt'),
  ],
})
registerDigRoutes(app, {
  authMiddleware,
  db,
  provider: createDigProvider({ baseUrl: process.env.DIG_SOURCE_URL }),
  onImported: (songId) => queueAutoIngest(songId),
  library: digLibrary,
})

// Cast devices at home. Admins only: guests are anonymous, and this plays music in the house.
registerCastRoutes(app, {
  authMiddleware,
  requireAdmin,
  networks: process.env.CAST_NETWORKS ?? '192.168.0.0/24',
  mediaBaseUrl: process.env.CAST_MEDIA_BASE_URL || 'https://music.micstec.com',
  isKaraokeSong,
  isImportedSong: (songId) => digLibrary.asset(`link.${songId}.mp3`) !== null,
  lyricVideo: createTvLyrics(WEB_ROOT),
  coverQuery,
})

async function gpuStatus() {
  const poolScript = path.join(REPO_DIR, 'scripts/karaoke/gpu_pool.py')
  return new Promise((resolve) => {
    execFile(
      GPU_POOL_PYTHON,
      [poolScript, 'status', '--json'],
      { timeout: 30000 },
      (error, stdout, stderr) => {
        try {
          if (error && !stdout) throw error
          const workers = JSON.parse(stdout || '[]')
          const ready = workers.filter((worker) => worker.ready)
          resolve({
            available: ready.length > 0,
            status: ready.length > 0 ? 200 : null,
            message: ready.length > 0
              ? `${ready.length} GPU worker${ready.length === 1 ? '' : 's'} ready.`
              : 'No GPU workers are ready. Start or provision a configured tunnel worker and retry.',
            workers,
            checkedAt: now(),
          })
        } catch (statusError) {
          resolve({
            available: false,
            status: null,
            message: `GPU pool check failed: ${statusError.message || stderr.trim()}`,
            workers: [],
            checkedAt: now(),
          })
        }
      },
    )
  })
}

// ─── Shared-song link previews ───────────────────────────────────────────────
// Chat apps (WeChat/WhatsApp/etc.) read the raw HTML without running JS, so the SPA's
// dynamic tab title never reaches them. nginx routes /music here; we serve the deployed
// index.html with the <title> and og: tags rewritten for the shared song, so previews
// show "song — note" while browsers still boot the exact same app.
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

let songMetaCache = { mtime: 0, songs: {} }
function songMeta(id) {
  try {
    const p = path.join(WEB_ROOT, 'metadata.json')
    const mtime = fs.statSync(p).mtimeMs
    if (mtime !== songMetaCache.mtime) {
      songMetaCache = { mtime, songs: JSON.parse(fs.readFileSync(p, 'utf8')).songs || {} }
    }
    return songMetaCache.songs[String(id)] || {}
  } catch {
    return {}
  }
}
// A replaced cover has a version, as browsers and Cloudflare keep a cover for a year.
function coverQuery(id) {
  const version = Number(songMeta(id).coverVersion)
  return version ? `?v=${version}` : ''
}

app.get(['/music', '/music/'], (req, res) => {
  let html
  try {
    html = fs.readFileSync(path.join(WEB_ROOT, 'index.html'), 'utf8')
  } catch {
    return res.status(404).send('not found')
  }
  const id = parseInt(req.query.song, 10)
  if (Number.isInteger(id) && id > 0 && id < 100000) {
    const note = typeof req.query.note === 'string' ? req.query.note.slice(0, 200).trim() : ''
    const host = req.headers.host || 'music.micstec.com'
    const title = songMeta(id).title || `Song ${id}`
    const label = note ? `${title} — ${note}` : title
    const url = `https://${host}/music/?song=${id}${note ? `&note=${encodeURIComponent(note)}` : ''}`
    const cover = digLibrary.asset(`poster/link.${id}.jpg`) ? `/api/dig/poster/${id}` : `/data/poster/link.${id}.jpg${coverQuery(id)}`
    const tags = [
      `<meta property="og:title" content="${escapeHtml(label)}">`,
      `<meta property="og:description" content="${escapeHtml(note || "Listen on Mic's Music Player")}">`,
      `<meta property="og:type" content="music.song">`,
      `<meta property="og:url" content="${escapeHtml(url)}">`,
      `<meta property="og:image" content="https://${escapeHtml(host)}${cover}">`,
      `<meta name="twitter:card" content="summary">`,
    ].join('\n    ')
    html = html.replace(
      /<title>.*?<\/title>/,
      `<title>${escapeHtml(label)} | Mic's Music Player</title>\n    ${tags}`,
    )
  }
  res.setHeader('Cache-Control', 'no-cache')
  res.type('html').send(html)
})

app.get('/api/health', (req, res) =>
  res.json({ success: true, data: { ok: true, configOk, users: db.prepare('SELECT COUNT(*) c FROM users').get().c, ts: now() } }),
)

// Create a guest identity: server-generated unique English username, long-lived token.
// Idempotent for callers that already carry a valid token.
app.post('/api/auth/guest', (req, res) => {
  if (!JWT_SECRET) return res.status(503).json({ success: false, message: 'auth not configured' })
  const existing = optionalAuth(req)
  if (existing) {
    let u = db.prepare('SELECT * FROM users WHERE id = ?').get(existing.sub)
    if (u) {
      u = recordSession(u.id, req)
      return res.json({ success: true, data: { token: signToken(u), user: publicUser(u) } })
    }
  }
  const ip = requestIp(req) || 'unknown'
  if (!guestRateOk(String(ip))) return res.status(429).json({ success: false, message: 'too many guest accounts' })
  const username = generateUsername()
  const timestamp = now()
  const info = db
    .prepare("INSERT INTO users (username, role, kind, created_at, last_login) VALUES (?, 'user', 'guest', ?, ?)")
    .run(username, timestamp, timestamp)
  const user = recordSession(info.lastInsertRowid, req)
  res.json({ success: true, data: { token: signToken(user), user: publicUser(user) } })
})

// Verify a Google ID token (from Google Identity Services), upsert the user, return a JWT.
// When the caller carries a guest token, the guest row is upgraded in place (keeps id,
// username, avatar, bio) so the identity "becomes" registered.
app.post('/api/auth/google', async (req, res) => {
  if (!configOk) return res.status(503).json({ success: false, message: 'auth not configured' })
  const { credential } = req.body || {}
  if (!credential) return res.status(400).json({ success: false, message: 'missing credential' })
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID })
    const p = ticket.getPayload()
    const email = (p.email || '').toLowerCase()
    if (!email || !p.email_verified) {
      return res.status(401).json({ success: false, message: 'unverified google account' })
    }
    const caller = optionalAuth(req)
    const guest = caller
      ? db.prepare("SELECT * FROM users WHERE id = ? AND kind = 'guest'").get(caller.sub)
      : null

    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
    if (!user && guest) {
      // Register: attach the Google account to the existing guest identity.
      const role = adminEmails.has(email) ? 'admin' : guest.role
      db.prepare("UPDATE users SET email = ?, name = ?, picture = ?, role = ?, kind = 'google', last_login = ? WHERE id = ?")
        .run(email, p.name || guest.name || '', p.picture || '', role, now(), guest.id)
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(guest.id)
    } else if (!user) {
      const role = adminEmails.has(email) ? 'admin' : 'user'
      const username = generateUsername()
      const info = db
        .prepare("INSERT INTO users (email, username, name, picture, role, kind, created_at, last_login) VALUES (?,?,?,?,?,'google',?,?)")
        .run(email, username, p.name || '', p.picture || '', role, now(), now())
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid)
    } else {
      db.prepare('UPDATE users SET name = ?, picture = ?, last_login = ? WHERE id = ?').run(
        p.name || user.name, p.picture || user.picture, now(), user.id,
      )
      // Bootstrap admins always keep admin.
      if (adminEmails.has(email) && user.role !== 'admin') {
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run('admin', user.id)
        user.role = 'admin'
      }
      // The Google account already exists — drop the now-orphaned guest row.
      if (guest && guest.id !== user.id) {
        db.prepare("DELETE FROM users WHERE id = ? AND kind = 'guest'").run(guest.id)
      }
    }
    user = recordSession(user.id, req, { login: true })
    res.json({ success: true, data: { token: signToken(user), user: publicUser(user) } })
  } catch {
    res.status(401).json({ success: false, message: 'google verification failed' })
  }
})

// ─── Self-service profile ────────────────────────────────────────────────────
app.patch('/api/profile', authMiddleware, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.auth.sub)
  if (!u) return res.status(401).json({ success: false, message: 'user gone' })
  const { username, name, bio, avatar } = req.body || {}

  if (username !== undefined) {
    if (typeof username !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{2,19}$/.test(username)) {
      return res.status(400).json({ success: false, message: 'username: 3-20 chars, letters/digits/_, starts with a letter' })
    }
    const clash = db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username, u.id)
    if (clash) return res.status(409).json({ success: false, message: 'username already taken' })
  }
  if (name !== undefined && (typeof name !== 'string' || name.length > 60)) {
    return res.status(400).json({ success: false, message: 'name too long (max 60)' })
  }
  if (bio !== undefined && (typeof bio !== 'string' || bio.length > 300)) {
    return res.status(400).json({ success: false, message: 'bio too long (max 300)' })
  }
  if (avatar !== undefined && avatar !== '' &&
      (typeof avatar !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(avatar) || avatar.length > 150000)) {
    return res.status(400).json({ success: false, message: 'avatar must be a small png/jpeg/webp image' })
  }

  db.prepare('UPDATE users SET username = ?, name = ?, bio = ?, avatar = ? WHERE id = ?').run(
    username !== undefined ? username : u.username,
    name !== undefined ? name : u.name,
    bio !== undefined ? bio : u.bio,
    avatar !== undefined ? avatar : u.avatar,
    u.id,
  )
  res.json({ success: true, data: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id)) })
})

app.get('/api/auth/me', authMiddleware, (req, res) => {
  const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(req.auth.sub)
  if (!existing) return res.status(401).json({ success: false, message: 'user gone' })
  const u = recordSession(existing.id, req)
  res.json({ success: true, data: publicUser(u) })
})

// Stateless JWT — logout is client-side (drop the token). Endpoint kept for symmetry.
app.post('/api/auth/logout', (req, res) => res.json({ success: true, data: {} }))

// ─── Registered-user playlists ─────────────────────────────────────────────
// Guest identities intentionally never reach these routes: their playlists stay
// on the current device. Google accounts use SQLite as the authoritative copy.
function requireRegistered(req, res, next) {
  const user = db.prepare('SELECT id, kind FROM users WHERE id = ?').get(req.auth.sub)
  if (!user) return res.status(401).json({ success: false, message: 'user gone' })
  if (user.kind !== 'google') {
    return res.status(403).json({ success: false, message: 'registered account required' })
  }
  req.registeredUser = user
  next()
}

function parsePlaylistId(value) {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

function normalizeSongIds(value) {
  if (!Array.isArray(value) || value.length > 5000) return null
  const ids = [...new Set(value.map(Number))]
  if (ids.some((id) => !Number.isInteger(id) || id <= 0 || id >= 100000)) return null
  return ids
}

function ensureDefaultPlaylist(userId) {
  let playlist = db.prepare(
    'SELECT id FROM playlists WHERE user_id = ? AND is_default = 1',
  ).get(userId)
  if (!playlist) {
    const timestamp = now()
    const info = db.prepare(`
      INSERT INTO playlists (user_id, name, is_default, created_at, updated_at)
      VALUES (?, '', 1, ?, ?)
    `).run(userId, timestamp, timestamp)
    playlist = { id: info.lastInsertRowid }
  }
  return playlist.id
}

function playlistData(userId, playlistId) {
  const row = db.prepare(`
    SELECT id, name, is_default, created_at, updated_at
    FROM playlists
    WHERE id = ? AND user_id = ?
  `).get(playlistId, userId)
  if (!row) return null
  const songs = db.prepare(`
    SELECT song_id
    FROM playlist_songs
    WHERE playlist_id = ?
    ORDER BY position, song_id
  `).all(row.id).map((item) => item.song_id)
  return {
    id: String(row.id),
    name: row.name,
    songs,
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function allPlaylistData(userId) {
  return db.prepare(`
    SELECT id
    FROM playlists
    WHERE user_id = ?
    ORDER BY is_default DESC, created_at, id
  `).all(userId).map((row) => playlistData(userId, row.id))
}

app.get('/api/playlists', authMiddleware, requireRegistered, (req, res) => {
  ensureDefaultPlaylist(req.registeredUser.id)
  res.json({ success: true, data: allPlaylistData(req.registeredUser.id) })
})

app.post('/api/playlists', authMiddleware, requireRegistered, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  const songs = req.body?.songs === undefined ? [] : normalizeSongIds(req.body.songs)
  if (!name || name.length > 80) {
    return res.status(400).json({ success: false, message: 'playlist name is required (max 80 characters)' })
  }
  if (!songs) return res.status(400).json({ success: false, message: 'songs must be valid song ids' })

  const timestamp = now()
  db.exec('BEGIN IMMEDIATE')
  try {
    const info = db.prepare(`
      INSERT INTO playlists (user_id, name, is_default, created_at, updated_at)
      VALUES (?, ?, 0, ?, ?)
    `).run(req.registeredUser.id, name, timestamp, timestamp)
    const insertSong = db.prepare(`
      INSERT INTO playlist_songs (playlist_id, song_id, position, added_at)
      VALUES (?, ?, ?, ?)
    `)
    songs.forEach((songId, position) => insertSong.run(info.lastInsertRowid, songId, position, timestamp))
    db.exec('COMMIT')
    res.status(201).json({
      success: true,
      data: playlistData(req.registeredUser.id, info.lastInsertRowid),
    })
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
})

app.put('/api/playlists/:id', authMiddleware, requireRegistered, (req, res) => {
  const playlistId = parsePlaylistId(req.params.id)
  if (!playlistId) return res.status(400).json({ success: false, message: 'invalid playlist id' })
  const current = playlistData(req.registeredUser.id, playlistId)
  if (!current) return res.status(404).json({ success: false, message: 'playlist not found' })

  const hasName = Object.prototype.hasOwnProperty.call(req.body || {}, 'name')
  const hasSongs = Object.prototype.hasOwnProperty.call(req.body || {}, 'songs')
  if (!hasName && !hasSongs) {
    return res.status(400).json({ success: false, message: 'name or songs is required' })
  }
  const name = hasName && typeof req.body.name === 'string' ? req.body.name.trim() : null
  const songs = hasSongs ? normalizeSongIds(req.body.songs) : null
  if (hasName && (!name || name.length > 80)) {
    return res.status(400).json({ success: false, message: 'playlist name is required (max 80 characters)' })
  }
  if (hasSongs && !songs) {
    return res.status(400).json({ success: false, message: 'songs must be valid song ids' })
  }

  const timestamp = now()
  db.exec('BEGIN IMMEDIATE')
  try {
    if (hasName) {
      db.prepare('UPDATE playlists SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?')
        .run(name, timestamp, playlistId, req.registeredUser.id)
    } else {
      db.prepare('UPDATE playlists SET updated_at = ? WHERE id = ? AND user_id = ?')
        .run(timestamp, playlistId, req.registeredUser.id)
    }
    if (hasSongs) {
      db.prepare('DELETE FROM playlist_songs WHERE playlist_id = ?').run(playlistId)
      const insertSong = db.prepare(`
        INSERT INTO playlist_songs (playlist_id, song_id, position, added_at)
        VALUES (?, ?, ?, ?)
      `)
      songs.forEach((songId, position) => insertSong.run(playlistId, songId, position, timestamp))
    }
    db.exec('COMMIT')
    res.json({ success: true, data: playlistData(req.registeredUser.id, playlistId) })
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
})

app.delete('/api/playlists/:id', authMiddleware, requireRegistered, (req, res) => {
  const playlistId = parsePlaylistId(req.params.id)
  if (!playlistId) return res.status(400).json({ success: false, message: 'invalid playlist id' })
  const playlist = db.prepare(`
    SELECT id, is_default
    FROM playlists
    WHERE id = ? AND user_id = ?
  `).get(playlistId, req.registeredUser.id)
  if (!playlist) return res.status(404).json({ success: false, message: 'playlist not found' })
  if (playlist.is_default) {
    return res.status(409).json({ success: false, message: 'the default playlist cannot be deleted' })
  }
  db.prepare('DELETE FROM playlists WHERE id = ? AND user_id = ?')
    .run(playlistId, req.registeredUser.id)
  res.json({ success: true, data: { id: String(playlistId) } })
})

// ─── Song categories/tags ──────────────────────────────────────────────────
function categoryData() {
  const categories = db.prepare(`
    SELECT c.id, c.slug, c.name_en, c.name_zh, c.is_default,
           COUNT(sc.song_id) AS song_count
    FROM categories c
    LEFT JOIN song_categories sc ON sc.category_id = c.id
    GROUP BY c.id
    ORDER BY c.is_default DESC, c.id
  `).all().map((row) => ({
    id: row.id,
    slug: row.slug,
    nameEn: row.name_en,
    nameZh: row.name_zh,
    isDefault: Boolean(row.is_default),
    songCount: row.song_count,
  }))
  const assignments = db.prepare(`
    SELECT song_id, category_id, source
    FROM song_categories
    ORDER BY song_id, category_id
  `).all().map((row) => ({ songId: row.song_id, categoryId: row.category_id, source: row.source }))
  const lockedSongIds = db.prepare('SELECT song_id FROM song_profile_locks ORDER BY song_id')
    .all().map((row) => row.song_id)
  return { categories, assignments, lockedSongIds }
}

// Public so every listener can browse the admin-curated tags.
app.get('/api/categories', (req, res) => {
  res.json({ success: true, data: categoryData() })
})

function categorySlug(name) {
  return String(name)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
}

app.post('/api/admin/categories', authMiddleware, requireAdmin, (req, res) => {
  const nameEn = typeof req.body?.nameEn === 'string' ? req.body.nameEn.trim() : ''
  const nameZh = typeof req.body?.nameZh === 'string' ? req.body.nameZh.trim() : ''
  if (!nameEn || !nameZh || nameEn.length > 60 || nameZh.length > 60) {
    return res.status(400).json({ success: false, message: 'English and Chinese names are required (max 60 characters)' })
  }
  const baseSlug = categorySlug(nameEn)
  if (!baseSlug) return res.status(400).json({ success: false, message: 'English name must contain letters or numbers' })

  let slug = baseSlug
  let suffix = 2
  while (db.prepare('SELECT 1 FROM categories WHERE slug = ?').get(slug)) {
    slug = `${baseSlug}-${suffix++}`
  }
  const timestamp = now()
  const info = db.prepare(`
    INSERT INTO categories (slug, name_en, name_zh, is_default, created_at)
    VALUES (?, ?, ?, 0, ?)
  `).run(slug, nameEn, nameZh, timestamp)
  const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid)
  res.status(201).json({
    success: true,
    data: {
      id: category.id,
      slug: category.slug,
      nameEn: category.name_en,
      nameZh: category.name_zh,
      isDefault: false,
      songCount: 0,
    },
  })
})

app.put('/api/admin/songs/:id/categories', authMiddleware, requireAdmin, (req, res) => {
  const songId = Number(req.params.id)
  const raw = Array.isArray(req.body?.categoryIds) ? req.body.categoryIds : null
  if (!Number.isInteger(songId) || songId <= 0 || songId >= 100000 || raw === null) {
    return res.status(400).json({ success: false, message: 'valid song id and categoryIds are required' })
  }
  const categoryIds = [...new Set(raw.map(Number))]
  if (categoryIds.length > 50 || categoryIds.some((id) => !Number.isInteger(id) || id <= 0)) {
    return res.status(400).json({ success: false, message: 'categoryIds must contain valid category ids' })
  }
  if (categoryIds.length) {
    const placeholders = categoryIds.map(() => '?').join(',')
    const existing = db.prepare(`SELECT id FROM categories WHERE id IN (${placeholders})`).all(...categoryIds)
    if (existing.length !== categoryIds.length) {
      return res.status(400).json({ success: false, message: 'one or more categories do not exist' })
    }
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare('DELETE FROM song_categories WHERE song_id = ?').run(songId)
    const insert = db.prepare(`
      INSERT INTO song_categories (song_id, category_id, tagged_by, source, created_at)
      VALUES (?, ?, ?, 'manual', ?)
    `)
    const timestamp = now()
    for (const categoryId of categoryIds) insert.run(songId, categoryId, req.auth.sub, timestamp)
    db.prepare(`
      INSERT INTO song_profile_locks (song_id, locked_by, locked_at)
      VALUES (?, ?, ?)
      ON CONFLICT(song_id) DO UPDATE SET locked_by = excluded.locked_by, locked_at = excluded.locked_at
    `).run(songId, req.auth.sub, timestamp)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  res.json({ success: true, data: { songId, categoryIds } })
})

// ─── Admin: batch jobs (ingest Phase 2, metadata) ───────────────────────────
// In-memory job registry (ephemeral; restart clears history).
const jobs = new Map()
let jobSeq = 0
let categoryProfileJobId = null

// Validate request ids — only positive integers, capped, deduped. No shell strings.
function parseIds(body, max) {
  const raw = Array.isArray(body?.ids) ? body.ids : []
  const ids = [...new Set(raw.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0 && n < 100000))]
  if (ids.length > max) return null
  return ids
}

// Spawn a repo script and stream its output into the job log.
// Args are passed as an array (no shell) → the ids can't inject shell.
function startJob(kind, argv, ids, email, extraEnv = {}, onFinished = () => {}) {
  const jobId = `job-${++jobSeq}`
  const job = { id: jobId, kind, ids, running: true, log: [], startedAt: now(), exitCode: null, by: email }
  jobs.set(jobId, job)

  const child = spawn('bash', argv, { cwd: REPO_DIR, env: { ...process.env, ...extraEnv } })
  const push = (buf) => {
    for (const line of buf.toString().split(/\r?\n/)) {
      if (line) { job.log.push(line); if (job.log.length > 2000) job.log.shift() }
    }
  }
  child.stdout.on('data', push)
  child.stderr.on('data', push)
  child.on('close', (code) => {
    if (!job.running) return
    job.running = false; job.exitCode = code; job.finishedAt = now()
    onFinished(code, job)
  })
  child.on('error', (e) => {
    job.running = false; job.exitCode = -1; job.finishedAt = now(); job.log.push(`spawn error: ${e.message}`)
    onFinished(-1, job)
  })
  return jobId
}

const digIngestionWorker = createDigIngestionWorker({
  db,
  run: (id) => new Promise((resolve, reject) => {
    startJob('ingest', ['scripts/karaoke/ingest.sh', String(id)], [id], 'automatic Dig song import', {}, (code, job) => {
      console.log(`[dig ingestion] song ${id}: ${code === 0 ? 'complete' : 'retry scheduled'} (${job.id})`)
      if (code === 0) resolve()
      else reject(new Error(`Ingestion exited ${code}; ${job.log.slice(-5).join('\n')}`))
    })
  }),
})
digIngestionWorker.start()

app.get('/api/admin/dig-ingestion', authMiddleware, requireAdmin, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ success: true, data: db.prepare('SELECT * FROM dig_ingestion ORDER BY updated_at DESC LIMIT 100').all() })
})

function publicJob(job) {
  if (!job) return null
  return {
    id: job.id, kind: job.kind, running: job.running, exitCode: job.exitCode,
    ids: job.ids, log: job.log, startedAt: job.startedAt, finishedAt: job.finishedAt || null,
  }
}

function jobStatus(req, res) {
  const job = jobs.get(req.params.jobId)
  if (!job) return res.status(404).json({ success: false, message: 'no such job' })
  res.json({ success: true, data: publicJob(job) })
}

// ─── Auto-ingest for Dig imports ─────────────────────────────────────────────
// A fresh "Add to library" import automatically runs the karaoke ingest
// pipeline (poster + synced lyrics + metadata + instrumental) so admins don't
// repeat it by hand. Runs serialize with manual ingests through the shared job
// registry (ingest.sh's own flock serializes across restarts too).
const autoIngestQueue = []
const autoIngestAttempts = new Map()
const AUTO_INGEST_MAX_ATTEMPTS = 3
let autoIngestActive = false
let autoIngestRetryTimer = null

function queueAutoIngest(songId) {
  if (!autoIngestQueue.includes(songId)) autoIngestQueue.push(songId)
  void pumpAutoIngest()
}

function scheduleAutoIngestRetry() {
  if (autoIngestRetryTimer || !autoIngestQueue.length) return
  autoIngestRetryTimer = setTimeout(() => {
    autoIngestRetryTimer = null
    void pumpAutoIngest()
  }, 60000)
}

async function pumpAutoIngest() {
  if (autoIngestActive || !autoIngestQueue.length) return
  if ([...jobs.values()].some((job) => job.running && (job.kind === 'ingest' || job.kind === 'ingest-auto'))) {
    scheduleAutoIngestRetry()
    return
  }
  let gpu
  try {
    gpu = await gpuStatus()
  } catch {
    gpu = { available: false, message: 'GPU pool check failed' }
  }
  if (autoIngestActive || !autoIngestQueue.length) return
  if (!gpu.available) {
    console.log(`[ingest-auto] GPU unavailable (${gpu.message || 'not ready'}) — ${autoIngestQueue.length} song(s) waiting`)
    scheduleAutoIngestRetry()
    return
  }
  autoIngestActive = true
  const ids = autoIngestQueue.splice(0, autoIngestQueue.length)
  const jobId = startJob('ingest-auto', ['scripts/karaoke/ingest.sh', ...ids.map(String)], ids, 'system:auto-ingest')
  console.log(`[ingest-auto] started job ${jobId} for ids ${ids.join(',')}`)
  const timer = setInterval(() => {
    const job = jobs.get(jobId)
    if (job && job.running) return
    clearInterval(timer)
    autoIngestActive = false
    if (job && job.exitCode === 0) {
      console.log(`[ingest-auto] job ${jobId} done for ids ${ids.join(',')}`)
      for (const id of ids) autoIngestAttempts.delete(id)
    } else {
      console.error(`[ingest-auto] job ${jobId} failed (exit ${job?.exitCode}) for ids ${ids.join(',')}`)
      for (const id of ids) {
        const attempts = (autoIngestAttempts.get(id) || 0) + 1
        if (attempts < AUTO_INGEST_MAX_ATTEMPTS && !autoIngestQueue.includes(id)) {
          autoIngestAttempts.set(id, attempts)
          autoIngestQueue.push(id)
        } else {
          autoIngestAttempts.delete(id)
          console.error(`[ingest-auto] giving up on id ${id} after ${attempts} attempts — run it from the Admin page`)
        }
      }
    }
    void pumpAutoIngest()
  }, 5000)
}

function startCategoryProfile(by = 'system') {
  const current = categoryProfileJobId ? jobs.get(categoryProfileJobId) : null
  if (current?.running) return current.id
  categoryProfileJobId = startJob(
    'category-profile',
    ['scripts/profile_categories.sh'],
    [],
    by,
    {
      CATEGORY_DB_PATH: path.join(DATA_DIR, 'auth.db'),
      CATEGORY_METADATA_PATH: path.join(WEB_ROOT, 'metadata.json'),
      CATEGORY_CACHE_PATH: path.join(DATA_DIR, 'artist_gender_cache.json'),
    },
  )
  return categoryProfileJobId
}

app.get('/api/admin/categories/profile', authMiddleware, requireAdmin, (req, res) => {
  const job = categoryProfileJobId ? jobs.get(categoryProfileJobId) : null
  res.json({ success: true, data: publicJob(job) })
})

app.post('/api/admin/categories/profile', authMiddleware, requireAdmin, (req, res) => {
  const current = categoryProfileJobId ? jobs.get(categoryProfileJobId) : null
  const alreadyRunning = Boolean(current?.running)
  const jobId = startCategoryProfile(req.auth.email || `user:${req.auth.sub}`)
  res.status(alreadyRunning ? 200 : 202).json({
    success: true,
    data: publicJob(jobs.get(jobId)),
    message: alreadyRunning ? 'category profiling is already running' : 'category profiling started',
  })
})

app.get('/api/admin/gpu-status', authMiddleware, requireAdmin, async (req, res) => {
  res.json({ success: true, data: await gpuStatus() })
})

app.post('/api/admin/ingest', authMiddleware, requireAdmin, async (req, res) => {
  const ids = parseIds(req.body, 200)
  if (!ids) return res.status(400).json({ success: false, message: 'too many ids (max 200)' })
  if (!ids.length) return res.status(400).json({ success: false, message: 'provide 1..N numeric song ids' })
  const gpu = await gpuStatus()
  if (!gpu.available) {
    return res.status(503).json({ success: false, message: gpu.message, data: { gpu } })
  }
  const jobId = startJob('ingest', ['scripts/karaoke/ingest.sh', ...ids.map(String)], ids, req.auth.email)
  res.json({ success: true, data: { jobId, ids } })
})

// Build song metadata (artist/album/year/genre) → data/metadata.json.
// Empty ids = process every song still missing metadata.
app.post('/api/admin/metadata', authMiddleware, requireAdmin, (req, res) => {
  const ids = parseIds(req.body, 500)
  if (!ids) return res.status(400).json({ success: false, message: 'too many ids (max 500)' })
  const argv = ids.length ? ['scripts/metadata.sh', ...ids.map(String)] : ['scripts/metadata.sh', '--auto']
  const jobId = startJob('metadata', argv, ids, req.auth.email)
  res.json({ success: true, data: { jobId, ids } })
})

app.get('/api/admin/ingest/:jobId', authMiddleware, requireAdmin, jobStatus)
app.get('/api/admin/jobs/:jobId', authMiddleware, requireAdmin, jobStatus)

// ─── Admin: user management (Phase 3) ────────────────────────────────────────
app.get('/api/admin/users', authMiddleware, requireAdmin, (req, res) => {
  const rows = db.prepare(`
    SELECT id, email, username, name, picture, avatar, bio, role, kind,
           created_at, last_login, last_seen, last_ip, last_user_agent, session_count
    FROM users
    ORDER BY id
  `).all()
  res.json({ success: true, data: rows })
})

app.post('/api/admin/users/purge', authMiddleware, requireAdmin, (req, res) => {
  const selfId = Number(req.auth.sub)
  let ids

  if (req.body?.all === true) {
    ids = db.prepare('SELECT id FROM users WHERE id != ? ORDER BY id').all(selfId).map((row) => row.id)
  } else {
    ids = parseIds(req.body, 1000)
    if (!ids) return res.status(400).json({ success: false, message: 'too many ids (max 1000)' })
    if (!ids.length) return res.status(400).json({ success: false, message: 'select at least one user' })
    ids = ids.filter((id) => id !== selfId)
  }

  const purged = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const remove = db.prepare('DELETE FROM users WHERE id = ? AND id != ?')
    for (const id of ids) {
      const result = remove.run(id, selfId)
      if (result.changes) purged.push(id)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  res.json({
    success: true,
    data: {
      ids: purged,
      count: purged.length,
      protectedUserId: selfId,
    },
  })
})

app.patch('/api/admin/users/:id', authMiddleware, requireAdmin, (req, res) => {
  const id = Number(req.params.id)
  const role = req.body?.role
  if (!['admin', 'user'].includes(role)) return res.status(400).json({ success: false, message: 'role must be admin|user' })
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id)
  if (!target) return res.status(404).json({ success: false, message: 'no such user' })
  // Guard against removing the last admin (or self-demotion causing lockout).
  if (target.role === 'admin' && role === 'user') {
    const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get().c
    if (admins <= 1) return res.status(400).json({ success: false, message: 'cannot demote the last admin' })
  }
  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id)
  res.json({ success: true, data: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)) })
})

app.delete('/api/admin/users/:id', authMiddleware, requireAdmin, (req, res) => {
  const id = Number(req.params.id)
  if (id === req.auth.sub) return res.status(400).json({ success: false, message: 'cannot delete yourself' })
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id)
  if (!target) return res.status(404).json({ success: false, message: 'no such user' })
  if (target.role === 'admin') {
    const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role = 'admin'").get().c
    if (admins <= 1) return res.status(400).json({ success: false, message: 'cannot delete the last admin' })
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id)
  res.json({ success: true, data: { id } })
})

const httpServer = app.listen(Number(PORT), '127.0.0.1', () => {
  console.log(`[auth] listening on 127.0.0.1:${PORT}`)
  const initialProfile = setTimeout(() => startCategoryProfile('system:startup'), 3000)
  initialProfile.unref()
  const profileSchedule = setInterval(
    () => startCategoryProfile('system:schedule'),
    6 * 60 * 60 * 1000,
  )
  profileSchedule.unref()
  // Backstop for auto-ingests deferred while the GPU pool was down.
  const autoIngestSweep = setInterval(() => { void pumpAutoIngest() }, 15 * 60 * 1000)
  autoIngestSweep.unref()
})
ktvRealtime.attach(httpServer)
