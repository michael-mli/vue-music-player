<template>
  <aside class="w-full lg:w-80 bg-light-card dark:bg-spotify-dark border-l border-light-border dark:border-spotify-light flex flex-col">
    <div class="p-4 border-b border-light-border dark:border-spotify-light flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-bold text-light-text-primary dark:text-white flex items-center gap-2">
        {{ $t('lyrics.title') }}
        <span
          v-if="syncedLines && syncedLines.length"
          class="text-[10px] uppercase tracking-wide font-semibold px-1.5 py-0.5 rounded bg-spotify-green/20 text-spotify-green"
        >{{ $t('lyrics.synced') }}</span>
      </h2>
      <div class="flex flex-wrap items-center gap-2">
        <!-- Auto-scroll toggle -->
        <button
          v-if="!(lyricsMode === 'auto' && hasSynced)"
          @click="toggleAutoScroll"
          class="p-1 rounded-full transition-colors duration-200"
          :class="autoScroll
            ? 'text-spotify-green hover:text-green-400'
            : 'text-light-text-secondary dark:text-gray-400 hover:text-light-text-primary dark:hover:text-white'"
          :title="autoScroll ? $t('lyrics.scrollOn') : $t('lyrics.scrollOff')"
        >
          <ArrowsUpDownIcon class="w-5 h-5" />
        </button>
        <!-- Manual/synced lyric mode toggle (only meaningful when the song has sync data) -->
        <div
          v-if="hasSynced"
          class="flex rounded-full bg-light-bg dark:bg-spotify-black border border-light-border dark:border-spotify-light p-0.5 text-[11px] font-medium flex-shrink-0"
        >
          <button
            @click="setLyricsMode('auto')"
            class="px-2 py-1 rounded-full transition-colors duration-200"
            :class="lyricsMode === 'auto'
              ? 'bg-spotify-green text-black'
              : 'text-light-text-secondary dark:text-gray-400 hover:text-light-text-primary dark:hover:text-white'"
          >{{ $t('lyrics.synced') }}</button>
          <button
            @click="setLyricsMode('manual')"
            class="px-2 py-1 rounded-full transition-colors duration-200"
            :class="lyricsMode === 'manual'
              ? 'bg-spotify-green text-black'
              : 'text-light-text-secondary dark:text-gray-400 hover:text-light-text-primary dark:hover:text-white'"
          >{{ $t('lyrics.manual') }}</button>
        </div>
        <button
          type="button"
          @click="$emit('close')"
          @keydown.space.stop
          class="whitespace-nowrap rounded-full border border-light-border px-2.5 py-1.5 text-xs font-medium text-light-text-primary transition-colors hover:bg-light-bg dark:border-spotify-light dark:text-white dark:hover:bg-spotify-light"
        >{{ $t('lyrics.close') }}</button>
        <button
          type="button"
          @click="$emit('close')"
          class="lg:hidden p-1 rounded-full text-light-text-secondary dark:text-gray-400 hover:text-light-text-primary dark:hover:text-white transition-colors duration-200"
          :aria-label="$t('lyrics.close')"
        >
          <XMarkIcon class="w-5 h-5" />
        </button>
      </div>
    </div>
    
    <div
      ref="scrollContainer"
      class="flex-1 overflow-y-auto spotify-scrollbar p-4 pb-8 lg:pb-4"
      @scroll="onUserScroll"
      @touchstart="onUserInteract"
      @mousedown="onUserInteract"
    >
      <!-- Same singing stage as Karaoke mode, for regular play too. It carries its own
           timing control and falls back to plain lyrics when the song has no sync data. -->
      <KaraokeGuide
        v-if="lyricsMode === 'auto' && currentSong"
        :lines="syncedLines || []"
        :loading="loading"
        :plain-lyrics="lyrics"
        compact
      >
        <template #plain-lyrics>
          <div class="lyrics-content" v-html="processedLyrics" @click="handleLyricsClick"></div>
        </template>
      </KaraokeGuide>

      <div v-else-if="loading" class="text-center text-light-text-secondary dark:text-gray-400">
        {{ $t('lyrics.loading') }}
      </div>

      <div
        v-else-if="lyrics"
        class="text-light-text-primary dark:text-white leading-relaxed whitespace-pre-line lyrics-content"
        v-html="processedLyrics"
        @click="handleLyricsClick"
      ></div>

      <div v-else class="text-center text-light-text-secondary dark:text-gray-400">
        {{ $t('lyrics.noLyrics') }}
      </div>
    </div>
    
    <!-- Image Modal -->
    <ImageModal
      :is-open="imageModal.isOpen"
      :image-src="imageModal.src"
      :image-alt="imageModal.alt"
      :image-title="imageModal.title"
      @close="closeImageModal"
    />
  </aside>
</template>

<script setup lang="ts">
import { ref, computed, watch, reactive, onUnmounted } from 'vue'
import { XMarkIcon, ArrowsUpDownIcon } from '@heroicons/vue/24/outline'
import { usePlayerStore } from '@/stores/player'
import { useSongsStore } from '@/stores/songs'
import ImageModal from '@/components/UI/ImageModal.vue'
import KaraokeGuide from '@/components/Lyrics/KaraokeGuide.vue'
import { escapeHtml, processLyricsContent } from '@/utils/htmlSanitizer'
import { hasManualLyrics } from '@/config'
import { lyricsService } from '@/services/lyricsService'
import { songService } from '@/services/songService'
import { useLyricsMode } from '@/composables/useLyricsMode'
import type { LyricLine } from '@/types'

// Define emits
defineEmits<{
  close: []
}>()

const playerStore = usePlayerStore()
const songsStore = useSongsStore()

// Shared manual/synced lyric display mode (persisted, mirrored in Karaoke.vue).
const { mode: lyricsMode, setMode: setLyricsMode } = useLyricsMode()

const lyrics = ref('')
const loading = ref(false)
const scrollContainer = ref<HTMLElement>()

// Synced lyrics (LRCLIB). When present, the singing stage follows them line by line
// instead of showing the plain-text view.
const syncedLines = ref<LyricLine[] | null>(null)
// Whether the current song actually has synced lyrics to switch between.
const hasSynced = computed(() => !!syncedLines.value && syncedLines.value.length > 0)

// Auto-scroll state
const autoScroll = ref(localStorage.getItem('lyrics-auto-scroll') !== 'false')
let userScrolling = false
let userScrollTimeout: number | null = null

const currentSong = computed(() => playerStore.currentSong)

// Image modal state
const imageModal = reactive({
  isOpen: false,
  src: '',
  alt: '',
  title: ''
})

// Process lyrics to handle HTML tags safely
const processedLyrics = computed(() => {
  if (!lyrics.value) return ''
  if (currentSong.value && (currentSong.value.lyricsMode === 'manual' || hasManualLyrics(currentSong.value.id))) {
    return escapeHtml(lyrics.value)
  }
  return processLyricsContent(lyrics.value)
})

function toggleAutoScroll() {
  autoScroll.value = !autoScroll.value
  localStorage.setItem('lyrics-auto-scroll', String(autoScroll.value))
  userScrolling = false
}

// Pause auto-scroll briefly when user manually scrolls
function onUserInteract() {
  if (!autoScroll.value) return
  userScrolling = true
  if (userScrollTimeout) clearTimeout(userScrollTimeout)
  userScrollTimeout = window.setTimeout(() => { userScrolling = false }, 5000)
}

function onUserScroll() {
  // Only mark as user-scrolling if triggered by user interaction (not programmatic)
  // We use the userScrolling flag set by touch/mousedown
}

// Proportional auto-scroll for plain lyrics; the singing stage follows synced lyrics itself.
watch(() => playerStore.currentTime, () => {
  if (lyricsMode.value === 'auto' && syncedLines.value && syncedLines.value.length) {
    return
  }

  // Plain mode: move proportionally through lyrics based on playback progress.
  if (!autoScroll.value || userScrolling || !scrollContainer.value || !lyrics.value) return
  if (!playerStore.isPlaying || playerStore.duration <= 0) return

  const progress = playerStore.currentTime / playerStore.duration
  const el = scrollContainer.value
  const maxScroll = el.scrollHeight - el.clientHeight
  if (maxScroll <= 0) return

  const targetScroll = progress * maxScroll
  el.scrollTo({ top: targetScroll, behavior: 'smooth' })
})

// Reset scroll position and synced-lyric state when song changes
watch(currentSong, () => {
  userScrolling = false
  syncedLines.value = null
  lyrics.value = ''
  if (scrollContainer.value) {
    scrollContainer.value.scrollTop = 0
  }
})

// Handle clicks on lyrics content (specifically for images)
function handleLyricsClick(event: Event) {
  const target = event.target as HTMLElement
  
  if (target.tagName === 'IMG' && target.classList.contains('lyrics-image')) {
    const img = target as HTMLImageElement
    
    imageModal.src = img.src
    imageModal.alt = img.alt || 'Lyrics image'
    imageModal.title = img.title || img.alt || 'Lyrics image'
    imageModal.isOpen = true
  }
}

// Close image modal
function closeImageModal() {
  imageModal.isOpen = false
}

let lyricsRequest = 0
watch(currentSong, async (newSong) => {
  const request = ++lyricsRequest
  if (newSong) {
    loading.value = true
    try {
      const plain = await songsStore.getSongLyrics(newSong.id)
      if (request === lyricsRequest) lyrics.value = plain
    } catch (error) {
      if (request === lyricsRequest) lyrics.value = ''
    } finally {
      if (request === lyricsRequest) loading.value = false
    }
    if (request !== lyricsRequest) return

    // Best-effort: fetch time-synced lyrics from LRCLIB. Runs after the plain lyrics so the
    // panel shows something immediately; if synced lyrics arrive (and the song hasn't
    // changed), the view upgrades to the karaoke line-by-line mode.
    const requestedId = newSong.id
    try {
      const duration = playerStore.duration > 0
        ? playerStore.duration
        : songService.getCachedDuration(newSong.id)
      const lines = await lyricsService.getSyncedLyrics(newSong, duration)
      if (request === lyricsRequest && currentSong.value?.id === requestedId) {
        syncedLines.value = lines
      }
    } catch {
      /* keep plain lyrics */
    }
  } else {
    lyrics.value = ''
    syncedLines.value = null
  }
}, { immediate: true })

onUnmounted(() => {
  if (userScrollTimeout) clearTimeout(userScrollTimeout)
})
</script>

<style scoped>
.lyrics-content {
  word-wrap: break-word;
  overflow-wrap: break-word;
}

/* Image styling within lyrics */
.lyrics-content :deep(.lyrics-image) {
  max-width: 100%;
  height: auto;
  border-radius: 8px;
  margin: 12px 0;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
  transition: transform 0.2s ease, box-shadow 0.2s ease;
  cursor: pointer;
  display: block;
}

.lyrics-content :deep(.lyrics-image:hover) {
  transform: scale(1.02);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
}

/* Dark mode adjustments for images */
.dark .lyrics-content :deep(.lyrics-image) {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
  border: 1px solid rgba(255, 255, 255, 0.1);
}

.dark .lyrics-content :deep(.lyrics-image:hover) {
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
  border-color: rgba(255, 255, 255, 0.2);
}

/* Error handling for broken images */
.lyrics-content :deep(.lyrics-image) {
  background: linear-gradient(45deg, #f0f0f0 25%, transparent 25%), 
              linear-gradient(-45deg, #f0f0f0 25%, transparent 25%), 
              linear-gradient(45deg, transparent 75%, #f0f0f0 75%), 
              linear-gradient(-45deg, transparent 75%, #f0f0f0 75%);
  background-size: 20px 20px;
  background-position: 0 0, 0 10px, 10px -10px, -10px 0px;
  min-height: 100px;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
}

.dark .lyrics-content :deep(.lyrics-image) {
  background: linear-gradient(45deg, #2a2a2a 25%, transparent 25%), 
              linear-gradient(-45deg, #2a2a2a 25%, transparent 25%), 
              linear-gradient(45deg, transparent 75%, #2a2a2a 75%), 
              linear-gradient(-45deg, transparent 75%, #2a2a2a 75%);
  background-size: 20px 20px;
  background-position: 0 0, 0 10px, 10px -10px, -10px 0px;
}

/* Image loading state */
.lyrics-content :deep(.lyrics-image[loading]) {
  opacity: 0.7;
  filter: blur(2px);
  transition: opacity 0.3s ease, filter 0.3s ease;
}

.lyrics-content :deep(.lyrics-image[loading="lazy"]:not([src])) {
  background-color: #f5f5f5;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 120px;
}

.dark .lyrics-content :deep(.lyrics-image[loading="lazy"]:not([src])) {
  background-color: #2a2a2a;
}

/* Text formatting support within lyrics */
.lyrics-content :deep(b), 
.lyrics-content :deep(strong) {
  font-weight: 600;
}

.lyrics-content :deep(i), 
.lyrics-content :deep(em) {
  font-style: italic;
}

.lyrics-content :deep(u) {
  text-decoration: underline;
}

/* Responsive adjustments */
@media (max-width: 768px) {
  .lyrics-content :deep(.lyrics-image) {
    margin: 8px 0;
    border-radius: 6px;
  }
}
</style>
