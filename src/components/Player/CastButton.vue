<template>
  <!-- Play on a Cast device: one at home through the server (admins), or one near this browser through Chrome. -->
  <div v-if="cast.available" ref="root" class="cast-control" :class="compact ? '' : 'relative'">
    <button
      type="button"
      data-action="cast"
      :class="[
        'rounded-full transition-colors duration-200',
        compact ? 'p-1' : 'p-2',
        cast.device ? 'text-spotify-green' : 'text-gray-400 hover:text-white',
        cast.connecting ? 'animate-pulse' : ''
      ]"
      :title="label"
      :aria-label="label"
      :aria-expanded="open"
      @click="toggle"
    >
      <svg :class="compact ? 'w-4 h-4' : 'w-5 h-5'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 8V6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5H14" />
        <path d="M3 12a7 7 0 0 1 7 7M3 15.5A3.5 3.5 0 0 1 6.5 19M3 19h.01" />
      </svg>
    </button>

    <p v-if="cast.notice && !open" role="status" :class="[panel, 'px-3 py-2 text-sm text-light-text-primary dark:text-white']">
      {{ $t(`cast.${cast.notice.key}`, { device: cast.notice.name }) }}
    </p>

    <div v-if="open" :class="[panel, 'py-1']" role="menu">
      <div class="flex items-center justify-between px-4 py-2">
        <h4 class="text-sm font-medium text-light-text-primary dark:text-white">{{ $t('cast.title') }}</h4>
        <button v-if="cast.remote" type="button" class="p-1 text-gray-400 hover:text-white disabled:opacity-50" :disabled="cast.searching"
          :title="$t('cast.search')" :aria-label="$t('cast.search')" @click="cast.loadDevices(true)">
          <ArrowPathIcon :class="['w-4 h-4', cast.searching ? 'animate-spin' : '']" />
        </button>
      </div>
      <p v-if="cast.notice" role="status" class="px-4 pb-2 text-xs text-yellow-600 dark:text-yellow-400">
        {{ $t(`cast.${cast.notice.key}`, { device: cast.notice.name }) }}
      </p>

      <button type="button" role="menuitem" :class="item" :disabled="!!cast.connecting" @click="playHere">
        <DevicePhoneMobileIcon class="w-5 h-5 shrink-0" :class="!cast.device ? 'text-spotify-green' : ''" />
        <span class="min-w-0 flex-1" :class="!cast.device ? 'text-spotify-green' : ''">{{ $t('cast.thisDevice') }}</span>
      </button>
      <button v-for="target in cast.devices" :key="target.id" type="button" role="menuitem" :data-cast-device="target.name" :class="item"
        :disabled="!!cast.connecting || (!player.currentSong && !playing(target))" @click="choose(target)">
        <component :is="target.video ? TvIcon : SpeakerWaveIcon" class="w-5 h-5 shrink-0" :class="chosen(target) ? 'text-spotify-green' : ''" />
        <span class="min-w-0 flex-1">
          <span class="block truncate" :class="chosen(target) ? 'text-spotify-green' : ''">{{ target.name }}</span>
          <span v-if="cast.connecting === target.id" class="block text-xs text-gray-400">{{ $t('cast.connecting') }}</span>
          <span v-else-if="!chosen(target) && playing(target)" class="block truncate text-xs text-gray-400">
            {{ $t('cast.playingSong', { title: playing(target) }) }}
          </span>
        </span>
      </button>
      <p v-if="cast.remote && !cast.devices.length" class="px-4 py-2 text-xs text-gray-400">
        {{ $t(cast.searching || !cast.searched ? 'cast.searching' : 'cast.none') }}
      </p>
      <button v-if="cast.chromeReady" type="button" role="menuitem" data-cast-device="chrome" :class="item"
        :disabled="!!cast.connecting || !player.currentSong" @click="choose(cast.chrome)">
        <SignalIcon class="w-5 h-5 shrink-0" :class="chosen(cast.chrome) ? 'text-spotify-green' : ''" />
        <span class="min-w-0 flex-1">
          <span class="block truncate" :class="chosen(cast.chrome) ? 'text-spotify-green' : ''">{{ chosen(cast.chrome) ? cast.device?.name : $t('cast.chrome') }}</span>
          <span v-if="!chosen(cast.chrome)" class="block text-xs text-gray-400">{{ $t(cast.connecting === cast.chrome.id ? 'cast.connecting' : 'cast.chromeHint') }}</span>
        </span>
      </button>

      <label v-if="cast.view?.volume && !cast.view.volume.fixed" class="flex items-center gap-3 px-4 py-2 text-gray-400">
        <SpeakerWaveIcon class="w-5 h-5 shrink-0" />
        <input type="range" min="0" max="1" step="0.02" class="min-w-0 flex-1 accent-spotify-green" :value="player.isMuted ? 0 : player.volume"
          :aria-label="$t('player.volume')" @input="player.setVolume(Number(($event.target as HTMLInputElement).value))" />
      </label>
      <button v-if="cast.device && !cast.connecting" type="button" data-action="cast-stop"
        class="mt-1 w-full border-t border-light-border dark:border-spotify-light px-4 py-2 text-left text-sm text-red-500 hover:bg-light-surface dark:hover:bg-spotify-light"
        @click="stopCast">{{ $t('cast.stop') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowPathIcon, DevicePhoneMobileIcon, SignalIcon, SpeakerWaveIcon, TvIcon } from '@heroicons/vue/24/outline'
import { useCastStore } from '@/stores/cast'
import { usePlayerStore } from '@/stores/player'
import type { CastDevice } from '@/types'

const props = defineProps<{ compact?: boolean }>()
const cast = useCastStore(), player = usePlayerStore(), { t } = useI18n()
const root = ref<HTMLElement | null>(null)
const open = ref(false)

// On a phone the panel spans the screen above the player bar; a menu hung on the button would not fit.
const panel = computed(() => [
  'z-50 rounded-lg border border-light-border dark:border-spotify-light bg-light-card dark:bg-spotify-dark shadow-lg',
  props.compact ? 'fixed inset-x-3 bottom-36 max-h-[60vh] overflow-y-auto' : 'absolute bottom-full left-0 mb-2 w-64',
])
const item = 'flex w-full items-center gap-3 px-4 py-2 text-left text-sm text-light-text-primary dark:text-white hover:bg-light-surface dark:hover:bg-spotify-light disabled:opacity-50'
const label = computed(() => cast.device ? t('cast.playingOn', { device: cast.device.name }) : t('cast.title'))

const chosen = (target: CastDevice) => cast.device?.id === target.id
const playing = (target: CastDevice) => target.playing && ['loading', 'playing', 'paused', 'buffering'].includes(target.playing.state) ? target.playing.song.title : ''

function toggle() {
  // With Chrome's list as the only choice, go straight to it.
  if (!cast.remote && !cast.device && !open.value) return void choose(cast.chrome)
  open.value = !open.value
  if (open.value) void cast.loadDevices()
}
async function choose(target: CastDevice) {
  await cast.castTo(target)
  if (cast.device?.id === target.id) open.value = false
}
function playHere() {
  open.value = false
  void cast.stop({ resume: true })
}
function stopCast() {
  open.value = false
  void cast.stop()
}

function closeOutside(event: Event) {
  if (!root.value?.contains(event.target as Node)) open.value = false
}
function closeOnEscape(event: KeyboardEvent) { if (event.key === 'Escape') open.value = false }
onMounted(() => { void cast.prepare(); document.addEventListener('click', closeOutside); document.addEventListener('keydown', closeOnEscape) })
onUnmounted(() => { document.removeEventListener('click', closeOutside); document.removeEventListener('keydown', closeOnEscape) })
</script>
