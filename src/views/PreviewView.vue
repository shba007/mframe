<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useClipboard, useEventListener, useLocalStorage, useSwipe } from '@vueuse/core'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import SlideshowOverlay from '@/components/SlideshowOverlay.vue'
import MotionBadge from '@/components/MotionBadge.vue'
import VariationPicker from '@/components/VariationPicker.vue'
import { extractPaletteFromImage } from '@/utils/extractPalette'
import { formatAspectRatio, variationSize } from '@/utils/aspectRatio'
import { TALL, WIDE, pick, useScreenRatio, variationsOf } from '@/utils/variations'
import { isLocalFilePath, resolveImageSrc } from '@/services/native'
import type { VariationChoice } from '@/types/app'

const props = defineProps<{
  id: string
}>()

const router = useRouter()
const store = useWallpaperStore()
const notify = useAppNotification()
const { copy, isSupported: clipboardSupported } = useClipboard({ legacy: true })

// Remembered for ordinary wallpapers. An NSFW one stays here unless that is chosen, every time.
const syncUsually = useLocalStorage('mframe-sync-to-peers', true)
const syncPrivate = ref(false)
const extractedPalette = ref<string[]>([])
const imageFailed = ref(false)
const useCors = ref(true)
const detailsOpen = ref(false)
const slideshowOpen = ref(false)
const stageRef = ref<HTMLElement | null>(null)

const item = computed(() => store.findById(props.id))
const isPrivate = computed(() => Boolean(item.value && store.isPrivateItem(item.value)))
const syncToPeers = computed({
  get: () => (isPrivate.value ? syncPrivate.value : syncUsually.value),
  set: (on) => {
    if (isPrivate.value) syncPrivate.value = on
    else syncUsually.value = on
  },
})
watch(
  () => props.id,
  () => {
    syncPrivate.value = false
  },
)

// The preview shows what this screen would get: the chosen version, or the best one there is.
// If that file cannot load, it falls back to the one for this kind of device.
const screenRatio = useScreenRatio()
const useFallback = ref(false)
const choice = computed<VariationChoice>({
  get: () => store.choiceOf(props.id),
  set: (value) => store.choose(props.id, value),
})
const best = computed(() =>
  item.value ? pick(item.value, screenRatio.value, choice.value) : undefined,
)
const fallback = computed(() =>
  item.value ? pick(item.value, store.isDesktop ? WIDE : TALL) : undefined,
)
const shown = computed(() => (useFallback.value ? fallback.value : best.value))
const imageSrc = computed(() => (shown.value ? resolveImageSrc(shown.value.url) : ''))

const videoFailed = ref(false)
const videoSrc = computed(() =>
  shown.value?.video && !videoFailed.value ? resolveImageSrc(shown.value.video) : '',
)
const shownKey = computed(() => `${videoSrc.value}|${imageSrc.value}`)

watch(best, (now, before) => {
  if (now?.url === before?.url && now?.video === before?.video) return
  useFallback.value = false
  imageFailed.value = false
  videoFailed.value = false
  extractedPalette.value = []
})

watch(
  () => props.id,
  () => {
    extractedPalette.value = []
    imageFailed.value = false
    useCors.value = true
    useFallback.value = false
    videoFailed.value = false
  },
)

// Next / previous walk the gallery's current filter, or everything for a frame outside it.
const sequence = computed(() =>
  store.filteredItems.some((entry) => entry.id === props.id) ? store.filteredItems : store.items,
)
const position = computed(() => sequence.value.findIndex((entry) => entry.id === props.id))
const canStep = computed(() => position.value >= 0 && sequence.value.length > 1)

function neighbour(delta: number) {
  const count = sequence.value.length
  return sequence.value[(position.value + delta + count) % count]
}

function openItem(id: string) {
  if (id === props.id) return
  void router.replace({ name: 'preview', params: { id } })
}

function step(delta: number) {
  if (!canStep.value) return
  const next = neighbour(delta)
  if (next) openItem(next.id)
}

useSwipe(stageRef, {
  threshold: 60,
  onSwipeEnd: (_event, direction) => {
    if (direction === 'left') step(1)
    else if (direction === 'right') step(-1)
  },
})

useEventListener(
  window,
  'keydown',
  (event: KeyboardEvent) => {
    if (slideshowOpen.value || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowRight') step(1)
    else if (event.key === 'ArrowLeft') step(-1)
    else if (event.key === 'i' || event.key === 'I') detailsOpen.value = !detailsOpen.value
    else if (event.key === 'Escape' && detailsOpen.value) {
      // Closing the drawer must not also leave fullscreen.
      event.stopImmediatePropagation()
      detailsOpen.value = false
    }
  },
  { capture: true },
)

// The slideshow goes on from where the preview's video is, and hands it back the same way.
const slideshowTime = ref(0)
let resumeAt = 0

function shownVideo() {
  return stageRef.value?.querySelector<HTMLVideoElement>(`video[data-id="${CSS.escape(props.id)}"]`)
}

function openSlideshow() {
  const playing = shownVideo()
  slideshowTime.value = playing?.currentTime ?? 0
  playing?.pause()
  slideshowOpen.value = true
}

function closeSlideshow(lastId: string, time = 0) {
  slideshowOpen.value = false
  const playing = lastId === props.id ? shownVideo() : null
  if (playing) {
    playing.currentTime = time
    void playing.play()?.catch(() => {})
    return
  }
  resumeAt = time
  openItem(lastId)
}

function onVideoReady(event: Event) {
  const element = event.target as HTMLVideoElement
  if (element.dataset.id !== props.id) return
  if (resumeAt) element.currentTime = resumeAt
  resumeAt = 0
}

const activeProgress = computed(() => {
  const prog = notify.progressToast.value
  if (!prog || !item.value) return null
  if (prog.id) {
    return prog.id === item.value.id ? prog : null
  }
  return prog.title === item.value.title ? prog : null
})

const applyButtonLabel = computed(() => {
  if (activeProgress.value) {
    return `${activeProgress.value.stage} · ${activeProgress.value.progress}%`
  }
  return store.applying ? 'Applying...' : 'Set wallpaper'
})

const displayPalette = computed<string[]>(() => {
  if (extractedPalette.value.length > 0) return extractedPalette.value
  return item.value?.palette ?? []
})

const displayTags = computed<string[]>(() => {
  const fromRegistry = item.value?.tags ?? []
  if (fromRegistry.length > 0) return fromRegistry
  return item.value ? [item.value.category] : []
})

const aspectRatio = computed(() =>
  shown.value
    ? formatAspectRatio(variationSize(shown.value, store.imageSizes[imageSrc.value]))
    : '—',
)

const resolution = computed(() => {
  const { width, height } = { ...shown.value, ...store.imageSizes[imageSrc.value] }
  return width && height ? `${width}×${height}` : item.value?.resolution
})

const isActive = computed(() =>
  Boolean(item.value && store.activeWallpaper?.item.id === item.value.id),
)

const isLocalItem = computed(() => Boolean(item.value && isLocalFilePath(best.value?.url ?? '')))

const hasChoice = computed(() => Boolean(item.value && variationsOf(item.value).length > 1))

const defaultApplyTarget = computed(() => {
  const configured = store.snapshot?.settings.defaultRemoteTarget
  if (configured) return configured
  return store.isDesktop ? 'all' : 'both'
})

// While images cross-fade, the outgoing one can still report late.
function isCurrentImage(img: HTMLImageElement) {
  return img.dataset.id === props.id
}

function onImageError(event: Event) {
  if (!isCurrentImage(event.target as HTMLImageElement)) return
  if (useCors.value) {
    // Some remote hosts omit CORS headers; retry without crossorigin so the image still displays.
    useCors.value = false
    return
  }
  if (!useFallback.value && fallback.value && fallback.value.url !== shown.value?.url) {
    useFallback.value = true
    useCors.value = true
    return
  }
  imageFailed.value = true
}

function retryImage() {
  useCors.value = true
  imageFailed.value = false
}

function onImageLoad(event: Event) {
  const img = event.target as HTMLImageElement
  if (!isCurrentImage(img)) return
  store.rememberImageSize(imageSrc.value, img)
  const palette = extractPaletteFromImage(img, 5)
  if (palette && palette.length > 0) {
    extractedPalette.value = palette
  }
}

async function copyHex(hex: string) {
  const upper = hex.toUpperCase()
  if (clipboardSupported.value) {
    await copy(hex)
    notify.showToast(`Copied ${upper}`)
  } else {
    notify.showToast(upper)
  }
}

function goBack() {
  router.push({ name: 'collections' })
}

async function handleApply() {
  if (!item.value) return
  await store.applyItem(item.value, defaultApplyTarget.value, syncToPeers.value)
  syncPrivate.value = false
}

const roundButton =
  'flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white transition-colors duration-150 hover:bg-accent focus-visible:outline-2 focus-visible:outline-accent'
</script>

<template>
  <main class="relative h-screen w-full overflow-hidden bg-black">
    <template v-if="item">
      <!-- Picture stage: the wallpaper takes the whole screen -->
      <div
        ref="stageRef"
        class="absolute inset-x-0 bottom-0 top-[var(--mf-titlebar-h)] touch-pan-y overflow-hidden"
        :class="{ 'lg:right-[320px]': detailsOpen }"
        @click="detailsOpen = false"
      >
        <!-- The whole image, never cropped; a blurred copy fills what its shape leaves over -->
        <Transition name="crossfade">
          <div
            v-if="!imageFailed"
            :key="`${item.id}-${shownKey}-${useCors ? 'cors' : 'plain'}`"
            class="absolute inset-0"
          >
            <img
              :src="imageSrc"
              alt=""
              aria-hidden="true"
              :crossorigin="useCors ? 'anonymous' : undefined"
              draggable="false"
              class="absolute inset-0 h-full w-full scale-110 select-none object-cover opacity-40 blur-2xl"
            />
            <img
              :data-id="item.id"
              :src="imageSrc"
              :alt="item.title"
              :crossorigin="useCors ? 'anonymous' : undefined"
              draggable="false"
              class="relative h-full w-full select-none object-contain"
              @load="onImageLoad"
              @error="onImageError"
            />
            <video
              v-if="videoSrc"
              :data-id="item.id"
              :src="videoSrc"
              autoplay
              muted
              loop
              playsinline
              class="absolute inset-0 h-full w-full object-contain"
              @loadedmetadata="onVideoReady"
              @error="videoFailed = true"
            />
          </div>
        </Transition>
        <div
          v-if="imageFailed"
          class="absolute inset-0 flex flex-col items-center justify-center bg-canvas-deep p-6 text-center text-text-muted"
        >
          <p class="font-display text-lg font-semibold text-text-primary">Image unavailable</p>
          <p class="mt-1 text-xs">Check your connection or registry URL.</p>
          <button
            type="button"
            class="mt-4 cursor-pointer rounded-[8px] border border-border-subtle bg-surface px-4 py-2 text-xs font-medium text-text-primary hover:border-accent"
            @click.stop="retryImage"
          >
            Retry
          </button>
        </div>
      </div>

      <!-- Back button + position and status chips -->
      <header
        class="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between px-3 sm:px-4"
        :class="{ 'lg:right-[320px]': detailsOpen }"
        :style="{
          paddingTop: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.75rem)',
        }"
      >
        <button
          type="button"
          aria-label="Back to frames"
          title="Back"
          class="pointer-events-auto"
          :class="roundButton"
          @click="goBack"
        >
          <svg
            class="h-4.5 w-4.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>

        <div class="flex items-center gap-1.5">
          <MotionBadge
            :live="shown?.motion === 'live'"
            :style-id="shown?.style"
            class="self-stretch"
          />
          <span
            v-if="isActive"
            class="rounded-full bg-accent px-2.5 py-1 font-display text-[10px] font-semibold uppercase tracking-[0.08em] text-white"
          >
            Active
          </span>
          <span
            v-if="canStep"
            class="rounded-full bg-black/55 px-2.5 py-1 font-display text-[10px] font-semibold tabular-nums tracking-[0.08em] text-white"
          >
            {{ position + 1 }} / {{ sequence.length }}
          </span>
        </div>
      </header>

      <template v-if="canStep">
        <button
          type="button"
          aria-label="Previous wallpaper"
          title="Previous (←)"
          class="absolute left-3 top-1/2 z-20 -translate-y-1/2 sm:left-4"
          :class="roundButton"
          @click="step(-1)"
        >
          <svg
            class="h-4.5 w-4.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="m15 18-6-6 6-6" />
          </svg>
        </button>
        <button
          type="button"
          aria-label="Next wallpaper"
          title="Next (→)"
          class="absolute right-3 top-1/2 z-20 -translate-y-1/2 transition-[right] sm:right-4"
          :class="[roundButton, detailsOpen ? 'lg:right-[21rem]' : '']"
          @click="step(1)"
        >
          <svg
            class="h-4.5 w-4.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="m9 18 6-6-6-6" />
          </svg>
        </button>
      </template>

      <!-- Caption and the stage actions -->
      <div
        class="safe-bottom-float pointer-events-none absolute inset-x-3 z-10 flex items-end justify-between gap-3 sm:inset-x-4"
        :class="{ 'lg:right-[21rem]': detailsOpen }"
      >
        <div class="min-w-0 rounded-[10px] bg-black/55 px-3 py-2">
          <p class="truncate font-display text-base font-semibold leading-tight text-white">
            {{ item.title }}
          </p>
          <p
            class="mt-0.5 truncate text-[10px] font-medium uppercase tracking-[0.08em] text-white/70"
          >
            {{ activeProgress ? applyButtonLabel : `${item.category} · ${aspectRatio}` }}
          </p>
        </div>

        <div class="pointer-events-auto flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="Start slideshow"
            title="Slideshow"
            :class="roundButton"
            @click="openSlideshow"
          >
            <svg class="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor">
              <path
                d="M7 4.5v15a1 1 0 0 0 1.5.87l12-7.5a1 1 0 0 0 0-1.74l-12-7.5A1 1 0 0 0 7 4.5Z"
              />
            </svg>
          </button>
          <button
            type="button"
            aria-label="Set wallpaper"
            :title="applyButtonLabel"
            :disabled="store.applying || Boolean(activeProgress)"
            class="disabled:cursor-default disabled:opacity-70"
            :class="roundButton"
            @click="handleApply"
          >
            <svg
              class="h-4.5 w-4.5"
              :class="{ 'animate-spin': store.applying || activeProgress }"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path v-if="store.applying || activeProgress" d="M21 12a9 9 0 1 1-6.2-8.56" />
              <template v-else>
                <circle cx="8" cy="9" r="2" />
                <path
                  d="m9 17 6.1-6.1a2 2 0 0 1 2.81.01L22 15V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2"
                />
                <path d="M8 21h8" />
                <path d="M12 17v4" />
              </template>
            </svg>
          </button>
          <button
            type="button"
            aria-label="Show details"
            title="Details (I)"
            :aria-expanded="detailsOpen"
            :class="roundButton"
            @click="detailsOpen = !detailsOpen"
          >
            <svg
              class="h-4.5 w-4.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 11v5" />
              <path d="M12 8h.01" />
            </svg>
          </button>
        </div>
      </div>

      <!-- Details drawer: from the right on desktop, from the bottom on narrow screens -->
      <Transition name="drawer">
        <aside
          v-if="detailsOpen"
          aria-label="Wallpaper details"
          class="mf-drawer absolute inset-x-0 bottom-0 z-30 flex max-h-[75vh] flex-col overflow-y-auto rounded-t-[16px] border-t border-border-subtle bg-surface lg:left-auto lg:top-[var(--mf-titlebar-h)] lg:max-h-none lg:w-[320px] lg:rounded-none lg:border-l lg:border-t-0"
        >
          <div class="flex items-start justify-between gap-3 px-5 pb-4 pt-5">
            <div class="min-w-0">
              <p class="mf-label">Frame · {{ item.category }}</p>
              <h1
                class="mt-1 truncate font-display text-2xl font-semibold leading-tight text-text-primary"
              >
                {{ item.title }}
              </h1>
              <p class="mt-1 text-xs text-text-secondary">By {{ item.author }}</p>
            </div>
            <button
              type="button"
              aria-label="Close details"
              title="Close (Esc)"
              class="-mr-1.5 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-text-muted transition-colors hover:bg-surface-elevated hover:text-text-primary"
              @click="detailsOpen = false"
            >
              <svg
                class="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
              >
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          </div>

          <div class="grid grid-cols-2 gap-3 border-t border-border-subtle px-5 py-4">
            <div>
              <p class="mf-label">Resolution</p>
              <p class="mf-value mt-1.5 text-xl font-semibold">{{ resolution }}</p>
            </div>
            <div>
              <p class="mf-label">Aspect ratio</p>
              <p class="mf-value mt-1.5 text-xl font-semibold">{{ aspectRatio }}</p>
            </div>
          </div>

          <VariationPicker v-if="hasChoice" v-model="choice" :item="item" :ratio="screenRatio" />

          <div class="border-t border-border-subtle px-5 py-4">
            <p class="mf-label">Palette · Click to copy</p>
            <div v-if="displayPalette.length > 0" class="mt-2.5 flex items-center gap-2">
              <button
                v-for="hex in displayPalette"
                :key="hex"
                type="button"
                :title="`Copy ${hex.toUpperCase()}`"
                :aria-label="`Copy color ${hex.toUpperCase()}`"
                class="h-6 w-6 cursor-pointer rounded-full border border-border-strong transition-transform duration-150 hover:scale-110 active:scale-95"
                :style="{ backgroundColor: hex }"
                @click="copyHex(hex)"
              />
            </div>
            <p v-else class="mt-2 text-xs text-text-muted">Palette unavailable</p>
          </div>

          <div v-if="displayTags.length > 0" class="border-t border-border-subtle px-5 py-4">
            <p class="mf-label">Tags</p>
            <div class="mt-2 flex flex-wrap gap-1.5">
              <span
                v-for="(tag, idx) in displayTags"
                :key="tag"
                class="rounded-full px-2.5 py-1 text-[11px] font-medium"
                :class="
                  idx === 0
                    ? 'bg-accent-bg text-accent dark:text-accent-soft'
                    : 'bg-surface-elevated text-text-secondary'
                "
              >
                {{ tag }}
              </span>
            </div>
          </div>

          <label
            class="flex cursor-pointer items-center justify-between gap-3 border-t border-border-subtle px-5 py-4"
          >
            <div>
              <p class="mf-label">Sync</p>
              <p class="mt-1 text-xs text-text-primary">
                <template v-if="store.pairedCount === 0">
                  No paired devices yet.
                  <RouterLink to="/devices" class="text-accent underline dark:text-accent-soft">
                    Pair one
                  </RouterLink>
                </template>
                <template v-else>
                  {{
                    isLocalItem
                      ? `Send this file to paired devices (${store.pairedCount})`
                      : `Push to paired devices (${store.pairedCount})`
                  }}
                </template>
              </p>
              <p v-if="isPrivate && store.pairedCount > 0" class="mt-1 text-xs text-text-secondary">
                NSFW stays on this device unless you turn this on. It then goes to your paired
                devices only, and they do not pass it on.
              </p>
              <p v-if="store.lostPeers.length" class="mt-1 text-xs text-danger">
                {{ store.lostPeers.map((p) => p.name).join(', ') }}
                {{ store.lostPeers.length === 1 ? 'needs' : 'need' }} pairing again.
                <RouterLink
                  :to="{ path: '/devices', query: { pair: store.lostPeers[0]?.deviceId } }"
                  class="underline"
                >
                  Pair again
                </RouterLink>
              </p>
            </div>
            <input v-model="syncToPeers" type="checkbox" />
          </label>

          <div
            class="mt-auto px-5 pt-3"
            style="padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 1.25rem)"
          >
            <button
              type="button"
              :disabled="store.applying || Boolean(activeProgress)"
              class="relative h-11 w-full cursor-pointer overflow-hidden rounded-[8px] bg-accent text-xs font-semibold text-white transition-all duration-150 hover:opacity-90 active:scale-[0.99] disabled:opacity-95"
              @click="handleApply"
            >
              <span
                v-if="activeProgress"
                aria-hidden="true"
                class="absolute inset-y-0 left-0 bg-white/25 transition-[width] duration-300 ease-out"
                :style="{ width: `${Math.min(100, Math.max(4, activeProgress.progress))}%` }"
              />
              <span class="relative z-10 px-3">
                {{ applyButtonLabel }}
              </span>
            </button>
          </div>
        </aside>
      </Transition>

      <SlideshowOverlay
        v-if="slideshowOpen"
        :items="sequence"
        :start-id="item.id"
        :choices="store.choices"
        :start-time="slideshowTime"
        @close="closeSlideshow"
      />
    </template>

    <div v-else class="flex h-full flex-col items-center justify-center bg-canvas px-6 text-center">
      <p class="font-display text-xl font-semibold text-text-primary">Wallpaper not found</p>
      <p class="mt-1 text-xs text-text-secondary">
        It may have been removed from your active registry.
      </p>
      <button
        type="button"
        class="mt-5 cursor-pointer rounded-[8px] bg-accent px-5 py-2.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
        @click="goBack"
      >
        Back to frames
      </button>
    </div>
  </main>
</template>