<script setup lang="ts">
import { computed, onMounted, ref, watchEffect } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { onKeyStroke } from '@vueuse/core'
import { isTauriRuntime } from '@/services/native'
import { useWallpaperStore } from '@/stores/wallpaper'

const store = useWallpaperStore()
const isFullscreen = ref(false)

const isDesktopTauri = computed(() => isTauriRuntime() && store.isDesktop)

const isVisible = computed(() => isDesktopTauri.value && !isFullscreen.value)

watchEffect(() => {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('has-titlebar', isVisible.value)
})

async function syncFullscreenState() {
  if (!isDesktopTauri.value) return
  try {
    isFullscreen.value = await getCurrentWindow().isFullscreen()
  } catch {
    isFullscreen.value = false
  }
}

async function toggleFullscreen() {
  if (!isDesktopTauri.value) return
  const next = !isFullscreen.value
  await getCurrentWindow().setFullscreen(next)
  isFullscreen.value = next
}

async function minimizeWindow() {
  if (!isDesktopTauri.value) return
  await getCurrentWindow().minimize()
}

async function toggleMaximize() {
  if (!isDesktopTauri.value) return
  await getCurrentWindow().toggleMaximize()
}

async function closeWindow() {
  if (!isDesktopTauri.value) return
  await getCurrentWindow().close()
}

onKeyStroke('Escape', () => {
  if (isFullscreen.value) {
    void toggleFullscreen()
  }
})

onKeyStroke('F11', (event) => {
  if (!isDesktopTauri.value) return
  event.preventDefault()
  void toggleFullscreen()
})

onMounted(() => {
  void syncFullscreenState()
})
</script>

<template>
  <!-- Double-clicking the drag region maximizes; Tauri handles that itself. -->
  <div
    v-if="isVisible"
    data-tauri-drag-region
    class="fixed inset-x-0 top-0 z-40 flex h-8 select-none items-center justify-between bg-canvas pl-3"
  >
    <img src="/logo.svg" alt="MFrame" class="pointer-events-none h-4 w-4 shrink-0" />

    <div class="flex h-full items-center">
      <button
        type="button"
        aria-label="Minimize window"
        title="Minimize"
        class="flex h-full w-[46px] cursor-pointer items-center justify-center text-text-primary/55 transition-colors duration-150 hover:bg-black/8 hover:text-text-primary dark:hover:bg-white/10"
        @click.stop="minimizeWindow"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-2.5 w-2.5"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          stroke-width="1"
          shape-rendering="crispEdges"
        >
          <path d="M0 5.5h10" />
        </svg>
      </button>

      <button
        type="button"
        aria-label="Maximize or restore window"
        title="Maximize"
        class="flex h-full w-[46px] cursor-pointer items-center justify-center text-text-primary/55 transition-colors duration-150 hover:bg-black/8 hover:text-text-primary dark:hover:bg-white/10"
        @click.stop="toggleMaximize"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-2.5 w-2.5"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          stroke-width="1"
          shape-rendering="crispEdges"
        >
          <path d="M.5 .5h9v9h-9z" />
        </svg>
      </button>

      <button
        type="button"
        aria-label="Close window"
        title="Close"
        class="flex h-full w-[46px] cursor-pointer items-center justify-center text-text-primary/55 transition-colors duration-150 hover:bg-danger hover:text-white"
        @click.stop="closeWindow"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          class="h-2.5 w-2.5"
          viewBox="0 0 10 10"
          fill="none"
          stroke="currentColor"
          stroke-width="1"
        >
          <path d="m.5 .5 9 9M9.5 .5l-9 9" />
        </svg>
      </button>
    </div>
  </div>
</template>