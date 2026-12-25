<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useEventListener, useWindowSize } from '@vueuse/core'
import { resolveImageSrc } from '@/services/native'
import { pick, variationsOf } from '@/utils/variations'
import { enterImmersive } from '@/composables/useImmersive'
import type { VariationChoice, WallpaperItem } from '@/types/app'

const SLIDE_MS = 7000
/** Pointer movement ignored for this long, so the starting click does not end the show. */
const GRACE_MS = 1000
const WAKE_DISTANCE_PX = 40
/** A video that is slower than this starts over its still as soon as it can. */
const VIDEO_WAIT_MS = 3000

const props = defineProps<{
  items: WallpaperItem[]
  startId: string
  /** The version chosen for an item, by its id. */
  choices?: Record<string, VariationChoice>
  /** Where the first item's video is, in seconds. */
  startTime?: number
}>()

const emit = defineEmits<{
  close: [id: string, time: number]
}>()

interface Slide {
  /** The same still without a video is the same slide; every video gets its own. */
  key: string
  id: string
  /** The still, which stays behind the video. */
  src: string
  ratio: number
  video: HTMLVideoElement | null
}

const slide = shallowRef<Slide | null>(null)

// The screen's shape decides the variant, not the device type: phones rotate and monitors stand.
const { width: screenWidth, height: screenHeight } = useWindowSize()
const screenRatio = computed(() => screenWidth.value / screenHeight.value)
const screenIsWide = computed(() => screenRatio.value >= 1)

// Crop to fill, unless that would throw away too much of the picture.
const contain = computed(() => {
  if (!slide.value) return false
  const mismatch = slide.value.ratio / screenRatio.value
  return mismatch > 1.7 || mismatch < 1 / 1.7
})

const shown = (item: WallpaperItem) => pick(item, screenRatio.value, props.choices?.[item.id])

/** Best image for this screen first; the others only stand in if it cannot be loaded. */
function sources(item: WallpaperItem): string[] {
  return [
    ...new Set([
      resolveImageSrc(shown(item).url),
      resolveImageSrc(item.url),
      ...variationsOf(item).map((v) => resolveImageSrc(v.url)),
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

const videos = new Set<HTMLVideoElement>()

/** Stops a video and lets go of its file and decoder. */
function release(video: HTMLVideoElement | null | undefined) {
  if (!video || !videos.delete(video)) return
  video.pause()
  video.removeAttribute('src')
  video.load()
  video.remove()
}

function loadStill(item: WallpaperItem): Promise<{ src: string; ratio: number } | null> {
  const [first, ...fallbacks] = sources(item)
  return new Promise((resolve) => {
    const loader = new Image()
    loader.onload = () =>
      resolve({
        src: loader.getAttribute('src') ?? '',
        ratio: loader.naturalWidth / loader.naturalHeight,
      })
    loader.onerror = () => {
      const fallback = fallbacks.shift()
      if (fallback) loader.src = fallback
      else resolve(null)
    }
    loader.src = first ?? ''
  })
}

/** A paused video that is ready to be seen, or null when it cannot play. */
function loadVideo(src: string, time: number): Promise<HTMLVideoElement | null> {
  if (!src) return Promise.resolve(null)
  const video = document.createElement('video')
  videos.add(video)
  video.muted = true
  video.loop = true
  video.playsInline = true
  video.preload = 'auto'
  if (time) video.currentTime = time
  video.className = 'absolute inset-0 h-full w-full'
  return new Promise((resolve) => {
    const wait = setTimeout(() => resolve(video), VIDEO_WAIT_MS)
    video.addEventListener('canplay', () => {
      clearTimeout(wait)
      resolve(video)
    })
    // Also takes it off the screen if it breaks later; the still is right behind it.
    video.addEventListener('error', () => {
      clearTimeout(wait)
      release(video)
      resolve(null)
    })
    video.src = src
    video.load()
  })
}

let loads = 0

async function load(item: WallpaperItem, time = 0): Promise<Slide | null> {
  const src = resolveImageSrc(shown(item).video ?? '')
  const [still, video] = await Promise.all([loadStill(item), loadVideo(src, time)])
  if (still && !disposed) {
    const key = video ? `video-${++loads}` : `${item.id}-${still.src}`
    return { key, id: item.id, ...still, video }
  }
  release(video)
  return null
}

let ahead: { id: string; wide: boolean; slide: Promise<Slide | null> } | undefined

function dropAhead() {
  void ahead?.slide.then((unused) => release(unused?.video))
  ahead = undefined
}

/** What was loaded ahead if it is this item in this shape, else a fresh load. */
function take(item: WallpaperItem, time: number) {
  if (ahead?.id === item.id && ahead.wide === screenIsWide.value && !time) {
    const { slide: ready } = ahead
    ahead = undefined
    return ready
  }
  dropAhead()
  return load(item, time)
}

/** Loads the item before swapping it in, so the screen never blanks between slides. */
async function show(target: number, step = 1, failures = 0, time = 0) {
  clearTimeout(timer)
  const count = props.items.length
  if (count === 0 || failures >= count) {
    close()
    return
  }
  const wrap = (at: number) => ((at % count) + count) % count
  const next = wrap(target)
  const item = props.items[next]
  if (!item) return
  const mine = ++request
  const loaded = await take(item, time)
  if (disposed || mine !== request) {
    release(loaded?.video)
    return
  }
  if (!loaded) {
    void show(next + step, step, failures + 1)
    return
  }
  index = next
  slide.value = loaded
  if (count < 2) return
  timer = setTimeout(() => void show(next + 1), SLIDE_MS)
  const following = props.items[wrap(next + step)]
  if (following) ahead = { id: following.id, wide: screenIsWide.value, slide: load(following) }
}

/** Puts a slide's video over its still and starts it. */
const vPlay = {
  mounted(el: HTMLElement, { value }: { value: Slide }) {
    const { video } = value
    if (!video || !videos.has(video)) return
    video.classList.add(!contain.value ? 'object-cover' : 'object-contain')
    el.append(video)
    void video.play()?.catch(() => {})
  },
}

/** The faded-out slide is gone, so its video can go too. */
function onLeft(el: Element) {
  release(el.querySelector('video'))
}

// Rotating the device swaps to the other variant of the frame on screen.
watch(screenIsWide, () => void show(index, 1, 0, slide.value?.video?.currentTime ?? 0))

function close() {
  emit('close', slide.value?.id ?? props.startId, slide.value?.video?.currentTime ?? 0)
}

// Capture phase, so Escape and arrows do not also reach the preview or title bar.
useEventListener(
  window,
  'keydown',
  (event: KeyboardEvent) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.key === 'ArrowRight') void show(index + 1)
    else if (event.key === 'ArrowLeft') void show(index - 1, -1)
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
  void show(index, 1, 0, props.startTime ?? 0)
  const undo = await enterImmersive()
  if (disposed) await undo()
  else restore = undo
})

onUnmounted(() => {
  disposed = true
  clearTimeout(timer)
  for (const video of videos) release(video)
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
      <Transition name="slide-fade" @after-leave="onLeft">
        <!-- A live item moves by itself; only a still one drifts. -->
        <div
          v-if="slide"
          :key="slide.key"
          v-play="slide"
          class="absolute inset-0"
          :class="{ 'slide-drift': !slide.video }"
        >
          <img
            :src="slide.src"
            alt=""
            class="absolute inset-0 h-full w-full"
            :class="contain ? 'object-contain' : 'object-cover'"
          />
        </div>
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