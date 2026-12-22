<script setup lang="ts">
import { computed, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useWallpaperStore } from '@/stores/wallpaper'
import { hasDualVariants, inferOrientation, resolveItemImageSrc } from '@/services/native'
import type { WallpaperItem } from '@/types/app'

type OrientationFilter = 'all' | 'fits' | 'landscape' | 'portrait'

const store = useWallpaperStore()
const failedImages = ref<Set<string>>(new Set())
const orientationFilter = ref<OrientationFilter>('all')

const filters: Array<{ id: OrientationFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'fits', label: 'Fits screen' },
  { id: 'landscape', label: 'Desktop' },
  { id: 'portrait', label: 'Mobile' },
]

const filteredItems = computed(() => {
  const all = store.items
  if (orientationFilter.value === 'all') return all
  return all.filter((item) => {
    if (hasDualVariants(item)) return true
    const ori = inferOrientation(item)
    if (ori === 'universal') return true
    if (orientationFilter.value === 'fits') {
      return store.isDesktop ? ori === 'landscape' : ori === 'portrait'
    }
    return ori === orientationFilter.value
  })
})

function itemBadge(item: WallpaperItem): string {
  if (store.activeWallpaper?.item.id === item.id) return 'ACTIVE'
  if (hasDualVariants(item)) return 'DUAL'
  const ori = inferOrientation(item)
  if (ori === 'landscape') return '16:9'
  if (ori === 'portrait') return '9:20'
  return item.resolution
}

function markImageFailed(id: string) {
  if (failedImages.value.has(id)) return
  const next = new Set(failedImages.value)
  next.add(id)
  failedImages.value = next
}
</script>

<template>
  <main class="safe-pt safe-pb mx-auto min-h-screen w-full max-w-7xl px-3 sm:px-5 lg:px-6">
    <!-- Loading skeleton matching the hairline bento grid -->
    <div
      v-if="store.loadingRegistry"
      class="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 sm:gap-3 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
    >
      <div
        v-for="idx in 9"
        :key="idx"
        class="animate-pulse rounded-[12px] border border-border-subtle bg-surface"
        :class="
          idx === 1
            ? 'aspect-[16/9] min-[420px]:col-span-2 lg:col-span-2 lg:row-span-2 lg:aspect-auto'
            : 'aspect-[4/5]'
        "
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

    <!-- Tight hairline bento frame grid -->
    <template v-else>
      <div
        class="mb-2.5 flex items-center justify-between gap-2 sm:mb-3"
        role="tablist"
        aria-label="Filter wallpapers by orientation"
      >
        <div
          class="inline-flex rounded-[10px] border border-border-subtle bg-surface p-0.5"
        >
          <button
            v-for="f in filters"
            :key="f.id"
            type="button"
            role="tab"
            :aria-selected="orientationFilter === f.id"
            class="cursor-pointer rounded-[8px] px-2.5 py-1 text-[11px] font-medium transition-colors duration-150"
            :class="
              orientationFilter === f.id
                ? 'bg-accent text-white'
                : 'text-text-secondary hover:text-text-primary'
            "
            @click="orientationFilter = f.id"
          >
            {{ f.label }}
          </button>
        </div>
        <span class="mf-label">{{ filteredItems.length }} frames</span>
      </div>

      <div
        class="grid grid-cols-1 gap-2.5 min-[420px]:grid-cols-2 sm:gap-3 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5"
      >
        <RouterLink
          v-for="(item, idx) in filteredItems"
          :key="item.id"
          :to="{ name: 'preview', params: { id: item.id } }"
          class="group relative overflow-hidden rounded-[12px] border bg-canvas-deep transition-colors duration-150"
          :class="[
            idx === 0
              ? 'aspect-[16/9] min-[420px]:col-span-2 lg:col-span-2 lg:row-span-2 lg:aspect-auto'
              : 'aspect-[4/5]',
            store.activeWallpaper?.item.id === item.id
              ? 'border-accent ring-2 ring-accent/60'
              : 'border-border-subtle hover:border-border-strong',
          ]"
        >
          <img
            v-if="!failedImages.has(item.id)"
            :src="resolveItemImageSrc(item, store.isDesktop)"
            :alt="item.title"
            loading="lazy"
            class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            @error="markImageFailed(item.id)"
          />
          <div
            v-else
            class="flex h-full w-full flex-col items-center justify-center bg-surface-elevated p-4 text-center text-text-muted"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-6 w-6 opacity-60"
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
            <span class="mt-2 text-[11px]">Image unavailable</span>
          </div>

          <!-- Flat bottom legibility scrim (no blur) -->
          <div
            class="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-black/85 via-black/40 to-transparent"
          />

          <!-- Top-left technical tag -->
          <span
            class="absolute left-2.5 top-2.5 rounded-[6px] px-2 py-0.5 font-display text-[10px] font-semibold uppercase tracking-[0.08em]"
            :class="
              store.activeWallpaper?.item.id === item.id || hasDualVariants(item)
                ? 'bg-accent text-white'
                : 'border border-white/15 bg-black/75 text-white'
            "
          >
            {{ itemBadge(item) }}
          </span>

          <!-- Top-right crisp arrow -->
          <span
            class="absolute right-2.5 top-2.5 flex h-7 w-7 items-center justify-center rounded-full border border-white/20 bg-black/70 text-white transition-colors duration-150 group-hover:border-accent group-hover:bg-accent"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              class="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <path d="M7 17 17 7" />
              <path d="M7 7h10v10" />
            </svg>
          </span>

          <!-- Bottom caption -->
          <div class="absolute inset-x-3 bottom-2.5">
            <p
              class="truncate font-semibold leading-tight text-white"
              :class="idx === 0 ? 'font-display text-lg tracking-wide sm:text-xl' : 'text-sm'"
            >
              {{ item.title }}
            </p>
            <p
              class="mt-0.5 truncate text-[10px] font-medium uppercase tracking-[0.08em] text-white/70"
            >
              {{ item.category }}
            </p>
          </div>
        </RouterLink>
      </div>
    </template>
  </main>
</template>