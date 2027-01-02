export interface Song {
  id: number
  title: string
  filename: string
  duration?: number
  lyrics?: string
  lyricsMode?: 'synced' | 'manual'
  isFavorite: boolean
  matchType?: 'title' | 'lyrics'
  artist?: string
  album?: string
  year?: number
  genre?: string
  language?: string
  categoryIds?: number[]
  profileLocked?: boolean
}

/** Per-song metadata built offline by scripts/build_metadata.py → /data/metadata.json */
export interface SongMeta {
  title?: string
  artist?: string
  album?: string
  year?: number
  genre?: string
  language?: string
  duration?: number
  /** 'manual' when an entry was corrected by hand: its title then replaces one a browser remembers. */
  source?: string
  /** Raised when the song's cover is replaced: browsers keep a cover for a year. */
  coverVersion?: number
}

/** Which metadata field the quick search filters on. */
export type SearchScope = 'all' | 'title' | 'artist' | 'album' | 'year' | 'genre' | 'lyrics'

export interface SongCategory {
  id: number
  slug: string
  nameEn: string
  nameZh: string
  isDefault: boolean
  songCount: number
}

export interface CategoryAssignment {
  songId: number
  categoryId: number
  source: 'auto' | 'manual'
}

export interface CategoryData {
  categories: SongCategory[]
  assignments: CategoryAssignment[]
  lockedSongIds: number[]
}

/** A single time-stamped lyric line (parsed from LRC). `time` is seconds from start. */
export interface LyricLine {
  time: number
  text: string
  /** Real word/segment timestamps from enhanced LRC, when supplied by the source. */
  words?: LyricWord[]
  /** Explicit end marker from enhanced LRC. Standard LRC only supplies starts. */
  endTime?: number
}

export interface LyricWord {
  time: number
  text: string
  endTime?: number
}

export interface Playlist {
  id: string
  name: string
  songs: number[]
  isDefault: boolean
  createdAt: Date
  updatedAt: Date
}

export interface PlayerState {
  currentSong: Song | null
  isPlaying: boolean
  volume: number
  isMuted: boolean
  currentTime: number
  duration: number
  shuffle: boolean
  repeat: 'none' | 'one' | 'all'
  queue: Song[]
  currentIndex: number
}

export interface User {
  username: string
  playlists: Playlist[]
  favorites: number[]
}

/** An identity: system-assigned guest or a registered (Google) account. */
export interface AuthUser {
  id: number
  email: string | null
  username: string
  name: string
  picture: string
  avatar?: string | null
  bio?: string | null
  role: 'admin' | 'user'
  kind: 'guest' | 'google'
}

export interface APIResponse<T> {
  success: boolean
  data: T
  message?: string
}

export type PlayMode = 'shuffle' | 'sequential' | 'repeat-one' | 'repeat-all'

export interface MediaSessionMetadata {
  title: string
  artist: string
  album?: string
  artwork?: MediaImage[]
}

/** A Cast device at home, as /api/cast lists it. */
export interface CastDevice {
  id: string
  name: string
  model: string
  /** Has a screen; speakers do not. */
  video: boolean
  playing: CastView | null
}

/** What plays on a Cast device: server/cast-player.js for remote cast, services/chromeCast.ts for Chrome's own. */
export interface CastView {
  song: { id: number; title: string }
  state: 'loading' | 'playing' | 'paused' | 'buffering' | 'ended' | 'failed' | 'lost'
  reason: string | null
  paused: boolean
  time: number
  duration: number
  karaoke: boolean
  sleep: number
  volume: { level: number; muted: boolean; fixed: boolean } | null
  hasPrevious: boolean
  hasNext: boolean
  shuffle: boolean
  repeat: 'none' | 'one' | 'all'
  /** Ids of explicitly requested songs still to play. */
  requested: number[]
}

export interface CastSong { id: number; title: string; artist: string; once?: boolean }
export interface CastOrder { upcoming: CastSong[]; shuffle: boolean; repeat: 'none' | 'one' | 'all'; karaoke: boolean }
export type CastAction = 'play' | 'resume' | 'pause' | 'next' | 'previous' | 'seek' | 'karaoke' | 'volume' | 'sleep' | 'order' | 'stop'

/** The player's line to the Cast device that plays for this page. */
export interface CastLink {
  /** A function body is read when the command is sent, so it is never out of date. */
  send(action: CastAction, body?: object | (() => object)): void
  position(): number
}
