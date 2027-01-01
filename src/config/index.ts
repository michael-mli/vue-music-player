import { shallowReactive } from 'vue'

/**
 * Application configuration
 * Centralized configuration management for different environments
 */

export interface AppConfig {
  // API Configuration
  apiBaseUrl: string
  musicBaseUrl: string
  lyricsBaseUrl: string
  posterBaseUrl: string
  
  // App Settings
  appTitle: string
  enableMockData: boolean

  // Karaoke
  karaokeEnabled: boolean
  karaokeBaseUrl: string
  castMediaBaseUrl: string
  lrclibBaseUrl: string
  // Fall back to the LRCLIB API when a song isn't in the server .lrc cache.
  lrclibFallback: boolean
  // Server-side synced-lyrics (.lrc) cache — avoids per-user LRCLIB API calls.
  syncedLyricsBaseUrl: string
  // Google Sign-In client id (public). Empty = login UI hidden.
  googleClientId: string
  
  // Audio Settings
  defaultVolume: number
  maxCachedSongs: number
  audioFormats: string[]
  
  // UI Settings
  songsPerPage: number
  searchDebounceMs: number
  
  // PWA Settings
  enableServiceWorker: boolean
  cacheStrategy: 'cacheFirst' | 'networkFirst' | 'staleWhileRevalidate'
}

// Default configuration
const defaultConfig: AppConfig = {
  // API Configuration
  apiBaseUrl: '/api',
  musicBaseUrl: '',
  lyricsBaseUrl: '/lyrics',
  posterBaseUrl: '/poster',

  // App Settings
  appTitle: "Mic's Music Player",
  enableMockData: false,

  // Karaoke
  karaokeEnabled: true,
  // Where instrumentals + manifest live. Empty = co-located with the music files
  // (musicBaseUrl). Override (e.g. "/karaoke") when the music dir is read-only.
  karaokeBaseUrl: '',
  // Public site a Cast device fetches songs from. Empty = this page's own address.
  castMediaBaseUrl: '',
  lrclibBaseUrl: 'https://lrclib.net',
  lrclibFallback: true,
  // Server-side .lrc cache (link.{id}.lrc). Served from a writable path.
  syncedLyricsBaseUrl: '/synced',
  googleClientId: '',
  
  // Audio Settings
  defaultVolume: 0.8,
  maxCachedSongs: 50,
  audioFormats: ['mp3', 'wav', 'ogg'],
  
  // UI Settings
  songsPerPage: 50,
  searchDebounceMs: 300,
  
  // PWA Settings
  enableServiceWorker: true,
  cacheStrategy: 'cacheFirst'
}

// Environment-specific configuration
const config: AppConfig = {
  ...defaultConfig,
  
  // Override with environment variables
  apiBaseUrl: import.meta.env.VITE_API_BASE_URL || defaultConfig.apiBaseUrl,
  musicBaseUrl: import.meta.env.VITE_MUSIC_BASE_URL || defaultConfig.musicBaseUrl,
  lyricsBaseUrl: import.meta.env.VITE_LYRICS_BASE_URL || defaultConfig.lyricsBaseUrl,
  posterBaseUrl: import.meta.env.VITE_POSTER_BASE_URL || defaultConfig.posterBaseUrl,
  castMediaBaseUrl: import.meta.env.VITE_CAST_MEDIA_BASE_URL || defaultConfig.castMediaBaseUrl,
  appTitle: import.meta.env.VITE_APP_TITLE || defaultConfig.appTitle,
  enableMockData: import.meta.env.VITE_ENABLE_MOCK_DATA === 'true',
  karaokeEnabled: import.meta.env.VITE_KARAOKE_ENABLED !== 'false',
  karaokeBaseUrl: import.meta.env.VITE_KARAOKE_BASE_URL || defaultConfig.karaokeBaseUrl,
  lrclibBaseUrl: import.meta.env.VITE_LRCLIB_BASE_URL || defaultConfig.lrclibBaseUrl,
  lrclibFallback: import.meta.env.VITE_LRCLIB_FALLBACK !== 'false',
  syncedLyricsBaseUrl: import.meta.env.VITE_SYNCED_LYRICS_BASE_URL || defaultConfig.syncedLyricsBaseUrl,
  googleClientId: import.meta.env.VITE_GOOGLE_CLIENT_ID || defaultConfig.googleClientId,
}

// Register imports before playback so all existing ID-based media callers agree.
const importedSongIds = new Set<number>()
const manualLyricsIds = new Set<number>()
export function hasManualLyrics(id: number): boolean { return manualLyricsIds.has(id) }
export function registerImportedSongIds(ids: number[], manualIds: number[] = []) {
  for (const id of ids) importedSongIds.add(id)
  for (const id of manualIds) manualLyricsIds.add(id)
}
function importedMediaUrl(filename: string, folder = ''): string | null {
  const id = Number(filename.match(/^link\.(\d+)\./)?.[1])
  return importedSongIds.has(id) ? getApiUrl(`/dig/files/${folder}${filename}`) : null
}

/** Get full URL for a music file, including imported songs. */
export function getMusicUrl(filename: string): string {
  const imported = importedMediaUrl(filename)
  if (imported) return imported
  const baseUrl = config.musicBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') ? '/' : ''
  return `${baseUrl}${separator}${filename}`
}

/**
 * Get full URL for a karaoke asset. Uses karaokeBaseUrl when set, otherwise falls back to
 * the music base (co-located with the originals). Override the base when the music dir is
 * read-only (e.g. an S3 mount) so instrumentals can be served from a writable path.
 */
export function getKaraokeUrl(filename: string): string {
  const baseUrl = config.karaokeBaseUrl || config.musicBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') ? '/' : ''
  return `${baseUrl}${separator}${filename}`
}

/**
 * Get the karaoke instrumental URL for a song id. Instrumentals are generated offline by
 * the vocal-removal pipeline (scripts/karaoke) and served as link.{id}.instrumental.mp3.
 * See KARAOKE.md.
 */
export function getInstrumentalUrl(songId: number): string {
  return getKaraokeUrl(`link.${songId}.instrumental.mp3`)
}

/**
 * Get the URL of the karaoke manifest (list of song ids that have an instrumental).
 */
export function getKaraokeManifestUrl(): string {
  return getKaraokeUrl('karaoke_manifest.json')
}

/**
 * Get the server-cached synced-lyrics (.lrc) URL for a song id. Populated offline by
 * scripts/karaoke/fetch_synced_lyrics.py so the browser never calls the LRCLIB API.
 */
export function getSyncedLyricsUrl(songId: number): string {
  const imported = importedMediaUrl(`link.${songId}.lrc`, 'synced/')
  if (imported) return imported
  const baseUrl = config.syncedLyricsBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') ? '/' : ''
  return `${baseUrl}${separator}link.${songId}.lrc`
}

/**
 * Get full URL for a lyrics file
 */
export function getLyricsUrl(filename: string): string {
  const imported = importedMediaUrl(filename, 'lyrics/')
  if (imported) return imported
  const baseUrl = config.lyricsBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') ? '/' : ''
  return `${baseUrl}${separator}${filename}`
}

/** Bundled fallback poster, used when a song has no downloaded cover art. */
export const DEFAULT_POSTER_URL = '/poster-default.svg'

// Covers replaced since browsers first kept them (for a year): song id -> version.
const coverVersions = shallowReactive(new Map<number, number>())
export function registerCoverVersions(versions: Iterable<[number, number]>) {
  for (const [id, version] of versions) coverVersions.set(id, version)
}

/**
 * Get the cover poster URL for a song id. Posters are downloaded into the music
 * store as poster/link.{id}.jpg; missing ones 404 and the <img> @error handler
 * swaps in DEFAULT_POSTER_URL.
 */
export function getPosterUrl(songId: number): string {
  if (importedSongIds.has(songId)) return getApiUrl(`/dig/poster/${songId}`)
  const baseUrl = config.posterBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') ? '/' : ''
  const version = coverVersions.get(songId)
  return `${baseUrl}${separator}link.${songId}.jpg${version ? `?v=${version}` : ''}`
}

/**
 * Get full API URL
 */
export function getApiUrl(endpoint: string): string {
  const baseUrl = config.apiBaseUrl
  const separator = baseUrl && !baseUrl.endsWith('/') && !endpoint.startsWith('/') ? '/' : ''
  return `${baseUrl}${separator}${endpoint}`
}

/**
 * Check if we're in development mode
 */
export function isDevelopment(): boolean {
  return import.meta.env.DEV
}

/**
 * Check if we're in production mode
 */
export function isProduction(): boolean {
  return import.meta.env.PROD
}

export default config
