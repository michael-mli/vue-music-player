<template>
  <div
    class="app flex flex-col h-full min-h-0 bg-light-bg dark:bg-spotify-black text-light-text-primary dark:text-white"
    @touchstart.passive="songSwipe.onTouchStart"
    @touchmove.passive="songSwipe.onTouchMove"
    @touchend="songSwipe.onTouchEnd"
    @touchcancel.passive="songSwipe.onTouchCancel"
  >
    <!-- Loading overlay for initial data load -->
    <div 
      v-if="!isDetachedPlayer && (songsStore.loading || songsStore.titleLoadingProgress >= 0)"
      class="fixed inset-0 z-[100] bg-light-bg dark:bg-spotify-black flex flex-col items-center justify-center"
    >
      <div class="flex flex-col items-center gap-4">
        <MusicalNoteIcon class="w-16 h-16 text-spotify-green animate-pulse" />
        <p class="text-lg font-medium text-light-text-primary dark:text-white">
          {{ songsStore.titleLoadingProgress >= 0 
            ? $t('app.loadingTitles', { progress: songsStore.titleLoadingProgress })
            : $t('app.loading') }}
        </p>
        <div v-if="songsStore.titleLoadingProgress >= 0" class="w-64 h-2 bg-light-border dark:bg-spotify-light rounded-full overflow-hidden">
          <div 
            class="h-full bg-spotify-green rounded-full transition-all duration-300"
            :style="{ width: songsStore.titleLoadingProgress + '%' }"
          ></div>
        </div>
      </div>
    </div>

    <!-- Main Content -->
    <div class="flex flex-1 min-h-0 overflow-hidden relative">
      <!-- Desktop Sidebar -->
      <Sidebar v-if="!isImmersiveRoute" class="hidden md:flex" />
      
      <!-- Mobile Sidebar Overlay -->
      <div 
        v-if="showMobileSidebar && !isImmersiveRoute"
        class="md:hidden fixed inset-0 z-50 flex"
      >
        <div 
          @click="showMobileSidebar = false"
          class="fixed inset-0 bg-black/50"
        ></div>
        <Sidebar class="relative z-50" @close-mobile="showMobileSidebar = false" />
      </div>
      
      <!-- Main View -->
      <main class="flex-1 min-h-0 min-w-0 flex flex-col bg-gradient-to-b from-light-surface to-light-bg dark:from-spotify-dark dark:to-spotify-black">
        <!-- Header -->
        <Header v-if="!isImmersiveRoute" @toggle-sidebar="showMobileSidebar = !showMobileSidebar" />
        
        <!-- Content Area with Lyrics. Positioned so the mobile lyrics overlay covers only
             this area and leaves the header and sidebar navigation usable. -->
        <div :data-song-swipe="!isDetachedPlayer ? '' : undefined" class="relative flex-1 min-h-0 overflow-hidden flex flex-col lg:flex-row">
          <!-- Router View -->
          <div class="flex-1 min-h-0 min-w-0 overflow-hidden">
            <RouterView />
          </div>
          
          <!-- Lyrics Panel - Desktop: sidebar, Mobile: overlay -->
          <!-- Only render when a song is loaded, so it never pops up on a fresh
               launch with no song selected (confusing on mobile). -->
          <LyricsPanel
            v-if="!isDetachedPlayer && showLyrics && playerStore.currentSong"
            class="lg:relative lg:w-80 absolute inset-x-0 bottom-0 top-0 lg:top-auto lg:bottom-auto z-30 lg:z-auto"
            @close="showLyrics = false"
          />
        </div>
      </main>
    </div>
    
    <!-- Keep the player in the flex layout so content reserves its actual height. -->
    <RouterLink v-if="karaokeDevice.grant && !isGuideRoute" to="/sing/guide"
      class="karaoke-pair-return flex min-h-[48px] shrink-0 items-center justify-center bg-spotify-green px-4 py-3 text-center text-sm font-semibold text-black">
      {{ $t('karaoke.guide.returnToPair') }} · {{ karaokeDevice.grant.name }}
    </RouterLink>
    <PlayerControls v-if="!isDetachedPlayer"
      @toggle-lyrics="showLyrics = !showLyrics" 
      @add-to-playlist="openAddToPlaylistFromPlayer"
      @toggle-visualizer="showVisualizer = !showVisualizer"
    />
    
    <!-- Music Visualizer -->
    <Teleport :to="fullscreenStage || 'body'" :disabled="!fullscreenStage">
      <MusicVisualizer v-if="!isDetachedPlayer"
        :is-visible="(showVisualizer && !playerStore.casting) || !!fullscreenStage"
        :embedded="!!fullscreenStage"
        @close="showVisualizer = false"
      />
    </Teleport>

    <!-- Floating karaoke recorder (shown while karaoke mode is on); fullscreen hides anything outside the stage -->
    <Teleport :to="fullscreenStage || 'body'" :disabled="!fullscreenStage">
      <FloatingRecorder v-if="!isDetachedPlayer" :embedded="!!fullscreenStage" />
    </Teleport>
    
    <!-- PWA Install Prompt -->
    <InstallPrompt 
      v-if="showInstallPrompt" 
      @close="hideInstallPrompt" 
      @install="handleInstall"
    />
    
    <!-- Update Available Notification -->
    <UpdateNotification 
      v-if="updateAvailable" 
      :updating="updating"
      :failed="updateFailed"
      @update="handleUpdate" 
      @dismiss="updateAvailable = false"
    />
    
    <!-- Add to Playlist Modal from Player -->
    <AddToPlaylistModal 
      v-if="showPlayerAddToPlaylistModal"
      :song="selectedSongFromPlayer"
      @close="closePlayerAddToPlaylistModal"
      @create-playlist="openCreatePlaylistFromPlayer"
    />
    
    <!-- Create Playlist Modal from Player -->
    <CreatePlaylistModal
      v-if="showPlayerCreatePlaylistModal"
      @close="closePlayerCreatePlaylistModal"
      @created="onPlayerPlaylistCreated"
    />

    <!-- One-time hint shown after a background-playback freeze is detected -->
    <BackgroundPlaybackHint v-if="!isDetachedPlayer" />

    <!-- Debug Panel (only visible when VITE_DEBUG_PLAYER=true) -->
    <DebugPanel />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { MusicalNoteIcon } from '@heroicons/vue/24/outline'
import { usePlayerStore } from '@/stores/player'
import { useCastStore } from '@/stores/cast'
import { useSongsStore } from '@/stores/songs'
import { usePlaylistsStore } from '@/stores/playlists'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import { useKaraokeGuideStore } from '@/stores/karaokeGuide'
import { useKaraokeDeviceStore } from '@/stores/karaokeDevice'
import { releaseAllMicStreams } from '@/composables/useMicDevices'
import { useMobileSongSwipe } from '@/composables/useMobileSongSwipe'
import { applyPwaUpdate } from '@/services/pwaUpdate'

// Components
import Sidebar from '@/components/UI/Sidebar.vue'
import Header from '@/components/UI/Header.vue'
import PlayerControls from '@/components/Player/PlayerControls.vue'
import LyricsPanel from '@/components/Lyrics/LyricsPanel.vue'
import InstallPrompt from '@/components/UI/InstallPrompt.vue'
import UpdateNotification from '@/components/UI/UpdateNotification.vue'
import AddToPlaylistModal from '@/components/UI/AddToPlaylistModal.vue'
import CreatePlaylistModal from '@/components/UI/CreatePlaylistModal.vue'
import MusicVisualizer from '@/components/Player/MusicVisualizer.vue'
import FloatingRecorder from '@/components/Player/FloatingRecorder.vue'
import BackgroundPlaybackHint from '@/components/UI/BackgroundPlaybackHint.vue'
import DebugPanel from '@/components/Debug/DebugPanel.vue'

// Stores
const playerStore = usePlayerStore()
const castStore = useCastStore()
const songsStore = useSongsStore()
const playlistsStore = usePlaylistsStore()
const authStore = useAuthStore()
const route = useRoute()
const router = useRouter()
const isPartyRoute = computed(() => route.path.startsWith('/party'))
const isGuideRoute = computed(() => route.name === 'KaraokeVocalGuide')
const isDetachedPlayer = computed(() => isPartyRoute.value || isGuideRoute.value)
const isImmersiveRoute = computed(() => route.name === 'PartyStage' || isGuideRoute.value)
const karaokeGuide = useKaraokeGuideStore()
const karaokeDevice = useKaraokeDeviceStore()

// Reactive state
// Lyrics/visualizer visibility lives in the ui store so other pages (e.g. the shared-song
// Music view) can toggle the same panels.
const { showLyrics, showVisualizer, fullscreenStage } = storeToRefs(useUiStore())
watch(isDetachedPlayer, (detached) => {
  playerStore.setPartyAudioOwnership(detached)
  if (detached) {
    showVisualizer.value = false
  }
}, { immediate: true, flush: 'sync' })
const showInstallPrompt = ref(false)
const updateAvailable = ref(false)
const updating = ref(false)
const updateFailed = ref(false)
const showMobileSidebar = ref(false)
const deferredPrompt = ref<any>(null)

const songSwipe = useMobileSongSwipe({
  enabled: () => !!playerStore.currentSong && !isDetachedPlayer.value && !showMobileSidebar.value,
  next: () => { if (playerStore.canPlayNext) void playerStore.nextSong() },
  previous: () => { if (playerStore.canPlayPrevious) void playerStore.previousSong() },
})

// Player modals state
const showPlayerAddToPlaylistModal = ref(false)
const showPlayerCreatePlaylistModal = ref(false)
const selectedSongFromPlayer = ref<any>(null)

// Auto-visualizer activation state
const inactivityTimer = ref<number | null>(null)
const INACTIVITY_TIMEOUT = 15 * 1000 // 15 seconds
let playlistsInitialized = false

function refreshPlaylistsOnResume() {
  if (playlistsInitialized) playlistsStore.fetchPlaylists()
}

function refreshPlaylistsWhenVisible() {
  if (document.visibilityState === 'visible') refreshPlaylistsOnResume()
}

watch(
  () => `${authStore.user?.id || ''}:${authStore.user?.kind || ''}`,
  () => {
    if (playlistsInitialized) playlistsStore.fetchPlaylists()
  },
)

let libraryInitialization: Promise<void> | null = null
function initializeLibrary() {
  if (!libraryInitialization) libraryInitialization = loadLibrary()
  return libraryInitialization
}

async function loadLibrary() {
  // Update readiness must not wait for catalog or lyric downloads.
  checkForUpdates()
  // Initialize audio
  playerStore.initializeAudio()

  // Resolve guest vs registered identity before selecting playlist storage.
  await authStore.ensureIdentity()

  // Load initial data (songs list returns instantly with cached titles)
  await Promise.all([
    songsStore.fetchSongs(),
    playlistsStore.fetchPlaylists()
  ])
  playlistsInitialized = true
  window.addEventListener('focus', refreshPlaylistsOnResume)
  window.addEventListener('online', refreshPlaylistsOnResume)
  document.addEventListener('visibilitychange', refreshPlaylistsWhenVisible)

  // Fetch any uncached titles in the background (shows progress overlay on first use)
  await songsStore.fetchUncachedTitles()
  
  // Auto-play a random song after data is loaded (skip if accessing direct song URL, or if a
  // Cast device still plays what this page started before it was reloaded)
  if (!isDirectSongAccess() && !isDetachedPlayer.value && !karaokeDevice.grant && !await castStore.restore()) {
    await startRandomSong()
  }
  
  // Check for PWA install prompt
  checkInstallPrompt()
  
  // Setup user activity listeners for auto-visualizer
  setupActivityListeners()
}

onMounted(async () => {
  await router.isReady()
  karaokeDevice.start()
  window.addEventListener('online', karaokeDevice.resume)
  window.addEventListener('focus', karaokeDevice.resume)
  document.addEventListener('visibilitychange', karaokeDevice.resume)
  if (isGuideRoute.value) {
    checkForUpdates()
  } else void initializeLibrary()
})
watch(isGuideRoute, guide => {
  karaokeDevice.setInGuide(guide)
  if (!guide) void initializeLibrary()
})

onUnmounted(() => {
  karaokeGuide.stop()
  karaokeDevice.stop()
  window.removeEventListener('online', karaokeDevice.resume)
  window.removeEventListener('focus', karaokeDevice.resume)
  document.removeEventListener('visibilitychange', karaokeDevice.resume)
  clearInactivityTimer()
  cleanupActivityListeners()
  window.removeEventListener('focus', refreshPlaylistsOnResume)
  window.removeEventListener('online', refreshPlaylistsOnResume)
  document.removeEventListener('visibilitychange', refreshPlaylistsWhenVisible)
  window.removeEventListener('party:sw-update-available', showAvailableUpdate)
})

function isDirectSongAccess(): boolean {
  // Check if we're on the music route with a song parameter
  return route.name === 'Music' && !!route.query.song
}

async function startRandomSong() {
  try {
    // Get all songs in order
    const allSongs = songsStore.songs
    if (allSongs.length > 0) {
      // Pick a random starting song
      const randomIndex = Math.floor(Math.random() * allSongs.length)
      const randomSong = allSongs[randomIndex]
      
      // Use the ordered songs list as queue, starting from the random song
      await playerStore.playSong(randomSong, allSongs, randomIndex)
      
      console.log(`Auto-started playing: ${randomSong.title}`)
    }
  } catch (error) {
    console.warn('Could not auto-start random song:', error)
  }
}

function checkInstallPrompt() {
  // Check if app can be installed
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault()
    deferredPrompt.value = e
    showInstallPrompt.value = true
  })
  
  // Check if app is already installed
  window.addEventListener('appinstalled', () => {
    showInstallPrompt.value = false
    deferredPrompt.value = null
    console.log('PWA was installed')
  })
}

function hideInstallPrompt() {
  showInstallPrompt.value = false
}

async function handleInstall() {
  if (!deferredPrompt.value) return
  
  try {
    // Show the install prompt
    deferredPrompt.value.prompt()
    
    // Wait for the user to respond to the prompt
    const { outcome } = await deferredPrompt.value.userChoice
    
    if (outcome === 'accepted') {
      console.log('User accepted the install prompt')
    } else {
      console.log('User dismissed the install prompt')
    }
    
    // Hide the install prompt
    hideInstallPrompt()
    deferredPrompt.value = null
  } catch (error) {
    console.error('Error during PWA installation:', error)
  }
}

function checkForUpdates() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('party:sw-update-available', showAvailableUpdate)
    void navigator.serviceWorker.getRegistration().then(registration => {
      if (navigator.serviceWorker.controller && registration?.waiting) showAvailableUpdate()
    })
  }
}

function showAvailableUpdate() { updateAvailable.value = true }

async function handleUpdate() {
  if (updating.value) return
  updating.value = true; updateFailed.value = false
  try { await applyPwaUpdate(navigator.serviceWorker, () => window.location.reload()) }
  catch { updateFailed.value = true }
  finally { updating.value = false }
}

// Player modal handlers
function openAddToPlaylistFromPlayer(song: any) {
  selectedSongFromPlayer.value = song
  showPlayerAddToPlaylistModal.value = true
}

function closePlayerAddToPlaylistModal() {
  showPlayerAddToPlaylistModal.value = false
  selectedSongFromPlayer.value = null
}

function openCreatePlaylistFromPlayer() {
  showPlayerAddToPlaylistModal.value = false
  showPlayerCreatePlaylistModal.value = true
}

function closePlayerCreatePlaylistModal() {
  showPlayerCreatePlaylistModal.value = false
}

function onPlayerPlaylistCreated() {
  // Playlist was created, reopen the add to playlist modal
  showPlayerCreatePlaylistModal.value = false
  showPlayerAddToPlaylistModal.value = true
}

// Auto-visualizer functions
function resetInactivityTimer() {
  if (inactivityTimer.value) {
    clearTimeout(inactivityTimer.value)
    inactivityTimer.value = null
  }
  
  // Only start timer if music is playing and visualizer is not already active
  if (playerStore.isPlaying && !playerStore.casting && !showVisualizer.value) {
    inactivityTimer.value = window.setTimeout(() => {
      showVisualizer.value = true
      console.log('Auto-activated visualizer after 15 seconds of inactivity')
    }, INACTIVITY_TIMEOUT)
  }
}

function clearInactivityTimer() {
  if (inactivityTimer.value) {
    clearTimeout(inactivityTimer.value)
    inactivityTimer.value = null
  }
}

function handleUserActivity() {
  // Reset timer on any user activity
  resetInactivityTimer()
}

function setupActivityListeners() {
  // Listen for various user activities
  const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click']
  events.forEach(event => {
    document.addEventListener(event, handleUserActivity, true)
  })
}

function cleanupActivityListeners() {
  // Remove activity listeners
  const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click']
  events.forEach(event => {
    document.removeEventListener(event, handleUserActivity, true)
  })
}

// Watch for player state changes
// Turning karaoke mode on opens the lyrics panel — singers need the words, and may not
// know about the lyrics toggle. The Karaoke page is excluded: it has its own synced
// lyrics stage (and on mobile the panel is an overlay that would cover it).
watch(() => playerStore.karaokeMode, (on) => {
  if (on && route.name !== 'Karaoke') showLyrics.value = true
  if (!on) releaseAllMicStreams()
})

// The singing stage in the lyrics panel is the default view while music plays, so open
// it whenever playback starts (phones included). Song changes mid-play keep isPlaying
// true, so a panel the user closed stays closed until playback is paused and restarted.
watch(() => playerStore.isPlaying, (isPlaying) => {
  if (isPlaying) {
    if (!isDetachedPlayer.value && route.name !== 'Karaoke') showLyrics.value = true
    resetInactivityTimer()
  } else {
    clearInactivityTimer()
  }
})

// Watch for visualizer state changes
watch(showVisualizer, (isVisible) => {
  if (isVisible) {
    // Clear timer when visualizer is manually activated
    clearInactivityTimer()
  } else if (playerStore.isPlaying) {
    // Restart timer when visualizer is closed and music is still playing
    resetInactivityTimer()
  }
})

// Global keyboard shortcuts
window.addEventListener('keydown', async (e) => {
  if (isDetachedPlayer.value) return
  if (e.target && (e.target as HTMLElement).tagName === 'INPUT') return
  
  switch (e.code) {
    case 'Space':
      e.preventDefault()
      await playerStore.togglePlay()
      break
    case 'ArrowRight':
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        await playerStore.nextSong()
      }
      break
    case 'ArrowLeft':
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        await playerStore.previousSong()
      }
      break
    case 'KeyL':
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        showLyrics.value = !showLyrics.value
      }
      break
  }
})
</script>

<style scoped>
.app {
  font-family: 'Inter', sans-serif;
}
</style>
