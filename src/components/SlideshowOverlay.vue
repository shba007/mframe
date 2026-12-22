<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useEventListener, useWindowSize } from '@vueuse/core'
import { resolveImageSrc, resolveItemImageSrc } from '@/services/native'
import { enterImmersive } from '@/composables/useImmersive'
import type { WallpaperItem } from '@/types/app'

const SLIDE_MS = 7000
/** Pointer movement ignored for this long, so the starting click does not end the show. */
const GRACE_MS = 1000
const WAKE_DISTANCE_PX = 40

const props = defineProps<{
  items: WallpaperItem[]
  startId: string
}>()

const emit = defineEmits<{
  close: [id: string]
}>()

const slide = ref<{ id: string; src: string; ratio: number } | null>(null)

// The screen's shape decides the variant, not the device type: phones rotate and monitors stand.
const { width: screenWidth, height: screenHeight } = useWindowSize()
const screenIsWide = computed(() => screenWidth.value >= screenHeight.value)

// Crop to fill, unless that would throw away too much of the picture.
const contain = computed(() => {
  if (!slide.value) return false
  const mismatch = slide.value.ratio / (screenWidth.value / screenHeight.value)
  return mismatch > 1.7 || mismatch < 1 / 1.7
})

/** Best image for this screen first; the others only stand in if it cannot be loaded. */
function sources(item: WallpaperItem): string[] {
  const wide = screenIsWide.value
  return [
    ...new Set([
      resolveItemImageSrc(item, wide),
      resolveImageSrc(item.url),
      resolveItemImageSrc(item, !wide),
    ]),
  ]
}

let index = Math.max(
  0,
  props.items.findIndex((item) => item.id === props.startId),
)
let timer: ReturnType<typeof setTimeout> | undefined
let request = 0
let disposed = false
let restore: (() => Promise<void>) | undefined
let startedAt = 0
let origin: { x: number; y: number } | null = null

/** Loads the image before swapping it in, so the screen never blanks between slides. */
function show(target: number, step = 1, failures = 0) {
  clearTimeout(timer)
  const count = props.items.length
  if (count === 0 || failures >= count) {
    close()
    return
  }
  const next = ((target % count) + count) % count
  const item = props.items[next]
  if (!item) return
  const [first, ...fallbacks] = sources(item)
  const mine = ++request
  const loader = new Image()
  loader.onload = () => {
    if (disposed || mine !== request) return
    index = next
    const ratio = loader.naturalWidth / loader.naturalHeight
    slide.value = { id: item.id, src: loader.getAttribute('src') ?? '', ratio }
    if (count > 1) timer = setTimeout(() => show(next + 1), SLIDE_MS)
  }
  loader.onerror = () => {
    if (disposed || mine !== request) return
    const fallback = fallbacks.shift()
    if (fallback) loader.src = fallback
    else show(next + step, step, failures + 1)
  }
  loader.src = first ?? ''
}

// Rotating the device swaps to the other variant of the frame on screen.
watch(screenIsWide, () => show(index))

function close() {
  emit('close', slide.value?.id ?? props.startId)
}

// Capture phase, so Escape and arrows do not also reach the preview or title bar.
useEventListener(
  window,
  'keydown',
  (event: KeyboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.key === 'ArrowRight') show(index + 1)
    else if (event.key === 'ArrowLeft') show(index - 1, -1)
    else close()
  },
  { capture: true },
)

useEventListener(window, 'pointermove', (event: PointerEvent) => {
  if (event.pointerType !== 'mouse' || Date.now() - startedAt < GRACE_MS) return
  origin ??= { x: event.clientX, y: event.clientY }
  if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > WAKE_DISTANCE_PX) close()
})

// Leaving browser fullscreen (Escape never reaches the page there) ends the show.
useEventListener(document, 'fullscreenchange', () => {
  if (!document.fullscreenElement) close()
})

onMounted(async () => {
  startedAt = Date.now()
  show(index)
  const undo = await enterImmersive()
  if (disposed) await undo()
  else restore = undo
})

onUnmounted(() => {
  disposed = true
  clearTimeout(timer)
  void restore?.()
})
</script>

<template>
  <Teleport to="body">
    <div
      role="dialog"
      aria-label="Slideshow. Click or press any key to exit."
      class="fixed inset-0 z-[100] cursor-none touch-none select-none overflow-hidden bg-black"
      @click="close"
    >
      <Transition name="slide-fade">
        <img
          v-if="slide"
          :key="slide.src"
          :src="slide.src"
          alt=""
          class="slide-drift absolute inset-0 h-full w-full"
          :class="contain ? 'object-contain' : 'object-cover'"
        />
      </Transition>
    </div>
  </Teleport>
</template>

<style scoped>
.slide-drift {
  animation: slide-drift 9s ease-out both;
}

@keyframes slide-drift {
  from {
    transform: scale(1);
  }
  to {
    transform: scale(1.06);
  }
}

.slide-fade-enter-active,
.slide-fade-leave-active {
  transition: opacity 1.2s ease;
}

.slide-fade-enter-from,
.slide-fade-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .slide-drift {
    animation: none;
  }

  .slide-fade-enter-active,
  .slide-fade-leave-active {
    transition: none;
  }
}
</style>