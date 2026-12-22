<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useClipboard } from '@vueuse/core'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import { extractPaletteFromImage } from '@/utils/extractPalette'
import {
  hasDualVariants,
  isLocalFilePath,
  resolveItemImageSrc,
  resolveVariantUrl,
} from '@/services/native'

const props = defineProps<{
  id: string
}>()

const router = useRouter()
const store = useWallpaperStore()
const notify = useAppNotification()
const { copy, isSupported: clipboardSupported } = useClipboard({ legacy: true })

const syncToPeers = ref(true)
const extractedPalette = ref<string[]>([])
const realDimensions = ref<string | null>(null)
const imageFailed = ref(false)
const useCors = ref(true)
const imgRef = ref<HTMLImageElement | null>(null)

const item = computed(() => store.findById(props.id))

watch(
  () => props.id,
  () => {
    extractedPalette.value = []
    realDimensions.value = null
    imageFailed.value = false
    useCors.value = true
  },
)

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
  return item.value ? [item.value.category, item.value.resolution] : []
})

const displayDimensions = computed(() => {
  if (realDimensions.value) return realDimensions.value
  return item.value?.dimensions ?? '—'
})

const isActive = computed(() =>
  Boolean(item.value && store.activeWallpaper?.item.id === item.value.id),
)

const isLocalItem = computed(() =>
  Boolean(item.value && isLocalFilePath(resolveVariantUrl(item.value, store.isDesktop))),
)

const isDual = computed(() => Boolean(item.value && hasDualVariants(item.value)))

const defaultApplyTarget = computed(() => {
  const configured = store.snapshot?.settings.defaultRemoteTarget
  if (configured) return configured
  return store.isDesktop ? 'all' : 'both'
})

function onImageError() {
  if (useCors.value) {
    // Some remote hosts omit CORS headers; retry without crossorigin so the image still displays.
    useCors.value = false
    return
  }
  imageFailed.value = true
}

function retryImage() {
  useCors.value = true
  imageFailed.value = false
}

function onImageLoad(event: Event) {
  const img = event.target as HTMLImageElement | null
  if (!img) return
  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
    realDimensions.value = `${img.naturalWidth}×${img.naturalHeight}`
  }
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
}
</script>

<template>
  <main class="relative flex h-screen w-full flex-col overflow-hidden bg-canvas-deep lg:flex-row">
    <template v-if="item">
      <!-- Picture stage (fills all available space on left on desktop, full viewport on mobile) -->
      <div class="relative min-h-0 flex-1 overflow-hidden bg-black">
        <img
          v-if="!imageFailed"
          ref="imgRef"
          :key="`${item.id}-${useCors ? 'cors' : 'plain'}`"
          :src="resolveItemImageSrc(item, store.isDesktop)"
          :alt="item.title"
          :crossorigin="useCors ? 'anonymous' : undefined"
          class="h-full w-full object-cover"
          @load="onImageLoad"
          @error="onImageError"
        />
        <div
          v-else
          class="flex h-full w-full flex-col items-center justify-center bg-canvas-deep p-6 text-center text-text-muted"
        >
          <p class="font-display text-lg font-semibold text-text-primary">Image unavailable</p>
          <p class="mt-1 text-xs">Check your connection or registry URL.</p>
          <button
            type="button"
            class="mt-4 cursor-pointer rounded-[8px] border border-border-subtle bg-surface px-4 py-2 text-xs font-medium text-text-primary hover:border-accent"
            @click="retryImage"
          >
            Retry
          </button>
        </div>

        <!-- Minimal top-left back button + status chip -->
        <header
          class="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between px-3 sm:px-4"
          :style="{
            paddingTop: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.75rem)',
          }"
        >
          <button
            type="button"
            aria-label="Back to frames"
            title="Back"
            class="pointer-events-auto flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/70 text-white transition-colors duration-150 hover:border-accent hover:bg-accent"
            @click="goBack"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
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
            <span
              v-if="isDual"
              class="rounded-[6px] border border-white/15 bg-black/75 px-2.5 py-1 font-display text-[10px] font-semibold uppercase tracking-[0.08em] text-white"
            >
              DUAL · {{ store.isDesktop ? 'LANDSCAPE' : 'PORTRAIT' }}
            </span>
            <span
              v-if="isActive"
              class="rounded-[6px] bg-accent px-2.5 py-1 font-display text-[10px] font-semibold uppercase tracking-[0.08em] text-white"
            >
              ACTIVE
            </span>
          </div>
        </header>
      </div>

      <!-- Hairline-grid inspector panel: fixed right column on desktop, bottom floating card on mobile -->
      <aside
        class="safe-bottom-float absolute inset-x-3 z-20 mx-auto max-h-[78vh] max-w-md overflow-y-auto rounded-[16px] border border-border-subtle bg-surface lg:static lg:inset-auto lg:mx-0 lg:flex lg:h-full lg:max-h-none lg:w-[360px] lg:max-w-none lg:shrink-0 lg:flex-col lg:rounded-none lg:border-y-0 lg:border-r-0 lg:border-l"
      >
        <div
          class="hidden lg:block lg:shrink-0"
          :style="{ height: 'var(--mf-titlebar-h)' }"
          aria-hidden="true"
        />

        <!-- Title cell -->
        <div class="border-b border-border-subtle p-4">
          <p class="mf-label">Frame · {{ item.category }}</p>
          <h1
            class="mt-1 truncate font-display text-2xl font-semibold leading-tight text-text-primary"
          >
            {{ item.title }}
          </h1>
          <p class="mt-1 text-xs text-text-secondary">By {{ item.author }}</p>
        </div>

        <!-- 2-column condensed readout strip -->
        <div class="grid grid-cols-2 border-b border-border-subtle">
          <div class="border-r border-border-subtle p-4">
            <p class="mf-label">Resolution</p>
            <p class="mf-value mt-1.5 text-[24px] font-semibold uppercase">
              {{ item.resolution }}
            </p>
          </div>
          <div class="p-4">
            <p class="mf-label">Dimensions</p>
            <p class="mf-value mt-1.5 truncate text-[22px] font-semibold">
              {{ displayDimensions }}
            </p>
          </div>
        </div>

        <!-- Palette cell -->
        <div class="border-b border-border-subtle p-4">
          <p class="mf-label">Palette · Click to copy</p>
          <div v-if="displayPalette.length > 0" class="mt-2.5 flex items-center gap-2">
            <button
              v-for="hex in displayPalette"
              :key="hex"
              type="button"
              :title="`Copy ${hex.toUpperCase()}`"
              :aria-label="`Copy color ${hex.toUpperCase()}`"
              class="h-7 w-7 cursor-pointer rounded-full border border-border-strong transition-transform duration-150 hover:scale-110 active:scale-95"
              :style="{ backgroundColor: hex }"
              @click="copyHex(hex)"
            />
          </div>
          <p v-else class="mt-2 text-xs text-text-muted">Palette unavailable</p>
        </div>

        <!-- Tags cell -->
        <div v-if="displayTags.length > 0" class="border-b border-border-subtle p-4">
          <p class="mf-label">Tags</p>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <span
              v-for="(tag, idx) in displayTags"
              :key="tag"
              class="rounded-[6px] border px-2.5 py-1 text-[11px] font-medium"
              :class="
                idx === 0
                  ? 'border-accent/50 bg-accent-bg text-accent-soft dark:text-accent-soft'
                  : 'border-border-subtle bg-surface-elevated text-text-secondary'
              "
            >
              {{ tag }}
            </span>
          </div>
        </div>

        <!-- Sync toggle cell -->
        <label
          class="flex items-center justify-between border-b border-border-subtle p-4"
          :class="isLocalItem ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'"
        >
          <div>
            <p class="mf-label">Sync</p>
            <p class="mt-1 text-xs text-text-primary">
              {{
                isLocalItem
                  ? 'Local file (this device only)'
                  : `Push to paired devices (${store.pairedCount})`
              }}
            </p>
          </div>
          <input v-model="syncToPeers" type="checkbox" :disabled="isLocalItem" />
        </label>

        <!-- Primary action cell pinned to bottom on desktop -->
        <div class="mt-auto p-4">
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
    </template>

    <div v-else class="flex flex-1 flex-col items-center justify-center px-6 text-center">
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