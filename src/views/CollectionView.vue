<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useElementSize } from '@vueuse/core'
import { useWallpaperStore } from '@/stores/wallpaper'
import CollectionIcon from '@/components/CollectionIcon.vue'
import MotionBadge from '@/components/MotionBadge.vue'
import { ALL_ICON } from '@/utils/collectionIcon'
import { resolveImageSrc } from '@/services/native'
import { formatAspectRatio, variationSize } from '@/utils/aspectRatio'
import { pick, useScreenRatio, variationsOf } from '@/utils/variations'
import type { WallpaperItem } from '@/types/app'

const store = useWallpaperStore()
const screenRatio = useScreenRatio()
const failedImages = ref<Set<string>>(new Set())

const tabs = computed(() => [
  { url: null, name: 'All', count: store.items.length, icon: ALL_ICON },
  ...store.collections,
])

// Coming back from the preview, keep the selected tab in view on narrow screens.
const tabsRef = ref<HTMLElement | null>(null)
onMounted(() => {
  const list = tabsRef.value
  const selected = list?.querySelector('[aria-selected="true"]')
  if (!list || !selected) return
  const overflow = selected.getBoundingClientRect().right - list.getBoundingClientRect().right
  if (overflow > 0) list.scrollLeft += overflow
})

const galleryRef = ref<HTMLElement | null>(null)
const { width: galleryWidth } = useElementSize(galleryRef)

function columnCount(width: number): number {
  if (width < 320) return 1
  if (width < 700) return 2
  if (width < 1000) return 3
  if (width < 1500) return 4
  return 5
}

/**
 * Masonry: every frame keeps its own shape and goes into the shortest column,
 * so reading order stays close to list order. Tiles are positioned absolutely
 * so a re-layout never re-creates (and reloads) an image.
 */
const layout = computed(() => {
  const width = galleryWidth.value
  const columns = columnCount(width)
  const gap = width < 700 ? 8 : 14
  const columnWidth = Math.max(0, (width - gap * (columns - 1)) / columns)
  const heights = Array.from({ length: columns }, () => 0)

  const tiles = store.filteredItems.map((item) => {
    // Always the best version for this screen, whatever was chosen in the preview.
    const shown = pick(item, screenRatio.value)
    const src = resolveImageSrc(shown.url)
    const size = variationSize(shown, store.imageSizes[src])
    // Extreme panoramas and strips are trimmed so no tile dominates.
    const shape = Math.min(2.4, Math.max(0.45, size.width / size.height))
    const column = heights.indexOf(Math.min(...heights))
    const x = column * (columnWidth + gap)
    const y = heights[column] ?? 0
    const height = columnWidth / shape
    heights[column] = y + height + gap
    return {
      item,
      shown,
      more: variationsOf(item).length - 1,
      src,
      ratio: formatAspectRatio(size),
      style: {
        transform: `translate(${x}px, ${y}px)`,
        width: `${columnWidth}px`,
        height: `${height}px`,
      },
    }
  })

  return { tiles, height: Math.max(0, Math.max(...heights) - gap) }
})

function isActive(item: WallpaperItem): boolean {
  return store.activeWallpaper?.item.id === item.id
}

function onImageLoad(src: string, event: Event) {
  store.rememberImageSize(src, event.target as HTMLImageElement)
}

function markImageFailed(id: string) {
  if (failedImages.value.has(id)) return
  const next = new Set(failedImages.value)
  next.add(id)
  failedImages.value = next
}
</script>

<template>
  <main class="safe-pt safe-pb mx-auto min-h-screen w-full max-w-[110rem] px-3 sm:px-6 lg:px-8">
    <!-- Loading skeleton with mixed frame shapes -->
    <div v-if="store.loadingRegistry" class="columns-2 gap-2 md:columns-3 md:gap-3.5 lg:columns-4">
      <div
        v-for="(shape, idx) in [
          'aspect-[3/2]',
          'aspect-[2/3]',
          'aspect-[1/1]',
          'aspect-[3/4]',
          'aspect-[16/9]',
          'aspect-[4/5]',
          'aspect-[2/3]',
          'aspect-[3/2]',
        ]"
        :key="idx"
        class="mb-2 animate-pulse break-inside-avoid rounded-[6px] bg-surface md:mb-3.5"
        :class="shape"
      />
    </div>

    <!-- Quiet empty state (plain words, single accent action) -->
    <div
      v-else-if="store.items.length === 0"
      class="mx-auto mt-10 flex max-w-md flex-col items-center justify-center rounded-[16px] border border-border-subtle bg-surface px-6 py-14 text-center"
    >
      <span
        class="mb-4 flex h-11 w-11 items-center justify-center rounded-[10px] border border-border-subtle bg-surface-elevated text-text-muted"
        aria-hidden="true"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-5 w-5"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </svg>
      </span>
      <p class="font-display text-xl font-semibold text-text-primary">No wallpapers yet</p>
      <p class="mt-1.5 max-w-xs text-sm text-text-secondary">
        {{
          store.registryError ??
          'Add a wallpaper registry JSON link in Settings to fill this frame.'
        }}
      </p>
      <RouterLink
        to="/settings"
        class="mt-5 rounded-[8px] bg-accent px-5 py-2.5 text-xs font-semibold text-white transition-opacity duration-150 hover:opacity-90"
      >
        Add a registry
      </RouterLink>
    </div>

    <template v-else>
      <div
        ref="tabsRef"
        class="mb-3 flex items-center gap-4 overflow-x-auto [scrollbar-width:none] sm:mb-4 sm:gap-5"
        role="tablist"
        aria-label="Collections"
      >
        <button
          v-for="tab in tabs"
          :key="tab.url ?? 'all'"
          type="button"
          role="tab"
          :aria-selected="store.activeCollection === tab.url"
          class="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-b-2 py-1 text-xs font-medium transition-colors duration-150"
          :class="
            store.activeCollection === tab.url
              ? 'border-accent text-text-primary'
              : 'border-transparent text-text-muted hover:text-text-primary'
          "
          @click="store.collectionFilter = tab.url"
        >
          <CollectionIcon :svg="tab.icon" />
          {{ tab.name }}
          <span class="tabular-nums text-text-muted">{{ tab.count }}</span>
        </button>
      </div>

      <div ref="galleryRef" class="relative" :style="{ height: `${layout.height}px` }">
        <RouterLink
          v-for="tile in layout.tiles"
          :key="tile.item.id"
          :to="{ name: 'preview', params: { id: tile.item.id } }"
          class="group absolute left-0 top-0 block overflow-hidden rounded-[6px] bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          :style="tile.style"
        >
          <img
            v-if="!failedImages.has(tile.item.id)"
            :src="tile.src"
            :alt="tile.item.title"
            loading="lazy"
            class="h-full w-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.03]"
            @load="onImageLoad(tile.src, $event)"
            @error="markImageFailed(tile.item.id)"
          />
          <div
            v-else
            class="flex h-full w-full items-center justify-center bg-surface-elevated p-4 text-center text-[11px] text-text-muted"
          >
            Image unavailable
          </div>

          <!-- Caption: on hover or keyboard focus; always shown on touch screens -->
          <div
            class="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent px-2.5 pb-2 pt-8 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          >
            <p class="truncate text-xs font-semibold leading-tight text-white">
              {{ tile.item.title }}
            </p>
            <p
              class="mt-0.5 truncate text-[9px] font-medium uppercase tracking-[0.08em] text-white/70"
            >
              {{ tile.item.category }} · {{ tile.ratio }}
            </p>
          </div>

          <MotionBadge
            :live="tile.shown.motion === 'live'"
            :style-id="tile.shown.style"
            :more="tile.more"
            class="absolute right-2 top-2"
          />

          <template v-if="isActive(tile.item)">
            <span
              class="pointer-events-none absolute inset-0 rounded-[6px] ring-2 ring-inset ring-accent"
            />
            <span
              class="absolute left-2 top-2 rounded-[6px] bg-accent px-2 py-0.5 font-display text-[10px] font-semibold uppercase tracking-[0.08em] text-white"
            >
              Active
            </span>
          </template>
        </RouterLink>
      </div>
    </template>
  </main>
</template>