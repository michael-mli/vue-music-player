<template>
  <div
    class="volume-control relative w-full py-2 cursor-pointer select-none touch-none group"
    @pointerdown="startDrag"
    @pointermove="drag"
    @pointerup="dragging = false"
    @pointercancel="dragging = false"
    ref="track"
  >
    <div class="relative w-full h-1 bg-gray-600 rounded-full">
      <div
        class="h-full rounded-full transition-colors duration-200 group-hover:bg-spotify-green"
        :class="dragging ? 'bg-spotify-green' : 'bg-white'"
        :style="{ width: `${displayVolume}%` }"
      ></div>
      <div
        class="absolute top-1/2 w-3 h-3 bg-white rounded-full shadow-lg -translate-y-1/2 -translate-x-1/2 group-hover:block"
        :class="dragging ? 'block' : 'hidden'"
        :style="{ left: `${displayVolume}%` }"
      ></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from 'vue'

interface Props {
  volume: number
  muted: boolean
}

interface Emits {
  (e: 'volume-change', volume: number): void
}

const props = defineProps<Props>()
const emit = defineEmits<Emits>()

const track = ref<HTMLElement>()
const dragging = ref(false)

const displayVolume = computed(() => props.muted ? 0 : props.volume * 100)

function startDrag(event: PointerEvent) {
  if (event.button !== 0) return
  // Keep following the pointer when it leaves the slider.
  track.value?.setPointerCapture(event.pointerId)
  dragging.value = true
  drag(event)
}

function drag(event: PointerEvent) {
  if (!dragging.value || !track.value) return
  const { left, width } = track.value.getBoundingClientRect()
  emit('volume-change', Math.max(0, Math.min(1, (event.clientX - left) / width)))
}
</script>
