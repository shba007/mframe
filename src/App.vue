<script setup lang="ts">
import { onMounted } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { useClipboard, useEventListener } from '@vueuse/core'
import BottomDock from '@/components/BottomDock.vue'
import WindowTitlebar from '@/components/WindowTitlebar.vue'
import { useWallpaperStore } from '@/stores/wallpaper'
import { initDarkMode } from '@/composables/useDarkMode'
import { useAppNotification } from '@/composables/useAppNotification'
import { useAppUpdater } from '@/composables/useAppUpdater'
import { resolveImageSrc } from '@/services/native'
import { pick, useScreenRatio } from '@/utils/variations'

const route = useRoute()
const router = useRouter()
const store = useWallpaperStore()
const screenRatio = useScreenRatio()
const notify = useAppNotification()
const updater = useAppUpdater({ checkOnStartup: true })
const { copy, isSupported: clipboardSupported } = useClipboard({ legacy: true })

initDarkMode()

onMounted(() => {
  void store.init()
})

// Android also says so itself, for when only one of its own screens was in front.
useEventListener(document, 'visibilitychange', () => {
  if (document.visibilityState === 'visible') void store.checkOnOpening()
})
useEventListener(window, 'mframe-front', () => void store.checkOnOpening())

function openSyncedWallpaper() {
  const synced = notify.syncToast.value
  if (!synced) return
  notify.dismissSyncToast()
  if (store.findById(synced.item.id)) {
    void router.push({ name: 'preview', params: { id: synced.item.id } })
  }
}

function pairAgain() {
  const lost = notify.pairingToast.value
  if (!lost) return
  notify.dismissPairingToast()
  void router.push({ path: '/devices', query: { pair: lost.deviceId } })
}

async function copyPinToast() {
  const active = notify.pinToast.value
  if (!active) return
  if (clipboardSupported.value) {
    await copy(active.pin)
  }
  notify.dismissPinToast()
  notify.showToast(`Copied pairing code`)
}

function formatPin(pin: string) {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin
}
</script>

<template>
  <div class="min-h-screen bg-canvas text-text-primary transition-colors">
    <WindowTitlebar />
    <RouterView v-slot="{ Component, route: currentRoute }">
      <Transition name="page" mode="out-in">
        <!-- Preview keeps one instance, so next / previous and the drawer do not remount it. -->
        <component
          :is="Component"
          :key="currentRoute.name === 'preview' ? 'preview' : currentRoute.fullPath"
        />
      </Transition>
    </RouterView>
    <Transition
      enter-active-class="transition duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="translate-y-4 opacity-0"
      enter-to-class="translate-y-0 opacity-100"
      leave-active-class="transition duration-180 ease-in"
      leave-from-class="translate-y-0 opacity-100"
      leave-to-class="translate-y-4 opacity-0"
    >
      <BottomDock v-if="route.name !== 'preview'" />
    </Transition>

    <!-- Dynamic Island background progress toast (hidden on Preview; shown inline in Apply button) -->
    <Transition
      enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <div
        v-if="notify.progressToast.value && route.name !== 'preview'"
        role="status"
        class="fixed left-1/2 z-50 flex w-fit max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-full border border-[#20202a] bg-[#0b0b0f] py-1.5 pr-4 pl-1.5 text-white shadow-[0_10px_30px_rgba(0,0,0,0.45)]"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
      >
        <div class="relative flex h-9 w-9 shrink-0 items-center justify-center">
          <svg class="h-9 w-9 -rotate-90" viewBox="0 0 36 36" aria-hidden="true">
            <circle
              cx="18"
              cy="18"
              r="14.5"
              fill="none"
              stroke="rgba(255,255,255,0.16)"
              stroke-width="3"
            />
            <circle
              cx="18"
              cy="18"
              r="14.5"
              fill="none"
              stroke="var(--mf-accent)"
              stroke-width="3"
              stroke-linecap="round"
              :stroke-dasharray="91.1"
              :stroke-dashoffset="
                91.1 * (1 - Math.min(100, Math.max(0, notify.progressToast.value.progress)) / 100)
              "
              class="transition-[stroke-dashoffset] duration-300 ease-out"
            />
          </svg>
          <span class="absolute font-mono text-[9px] font-semibold text-white">
            {{ notify.progressToast.value.progress }}
          </span>
        </div>

        <div class="min-w-0">
          <p class="truncate font-display text-xs font-semibold leading-tight text-white">
            {{ notify.progressToast.value.title }}
          </p>
          <p class="mt-0.5 truncate text-[10px] font-medium text-white/60">
            {{ notify.progressToast.value.stage }}
          </p>
        </div>
      </div>
    </Transition>

    <!-- Dynamic Island auto-update ready toast -->
    <Transition
      enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <div
        v-if="
          updater.showToast.value &&
          updater.isReadyToInstall.value &&
          !(notify.progressToast.value && route.name !== 'preview') &&
          !notify.syncToast.value &&
          !notify.pinToast.value
        "
        role="status"
        class="fixed left-1/2 z-50 flex w-fit max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-full border border-[#20202a] bg-[#0b0b0f] py-1.5 pr-1.5 pl-4 text-white shadow-[0_10px_30px_rgba(0,0,0,0.45)]"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
      >
        <div class="min-w-0">
          <p class="truncate font-display text-xs font-semibold leading-tight text-white">
            {{ updater.isAndroid.value ? 'Update available' : 'Update ready' }}
          </p>
          <p class="mt-0.5 truncate text-[10px] font-medium text-white/60">
            v{{ updater.version.value }} ·
            {{
              updater.isAndroid.value
                ? `${Math.round(updater.downloadSize.value / 1e6)} MB`
                : 'downloaded'
            }}
          </p>
        </div>

        <button
          type="button"
          :disabled="updater.isApplying.value"
          class="shrink-0 cursor-pointer rounded-full px-2 py-1 text-[11px] font-medium text-white/60 transition-colors hover:text-white"
          @click="updater.dismissToast()"
        >
          Later
        </button>

        <button
          type="button"
          :disabled="updater.isApplying.value"
          class="shrink-0 cursor-pointer rounded-full bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60"
          @click="updater.applyUpdate()"
        >
          <template v-if="updater.isAndroid.value">
            {{ updater.isApplying.value ? `${updater.progress.value}%` : 'Update' }}
          </template>
          <template v-else>{{ updater.isApplying.value ? 'Applying...' : 'Apply' }}</template>
        </button>
      </div>
    </Transition>

    <!-- Dynamic Island toast when wallpaper updates from another device -->
    <Transition
      enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <button
        v-if="notify.syncToast.value && !notify.progressToast.value"
        type="button"
        role="status"
        class="fixed left-1/2 z-50 flex w-fit max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 cursor-pointer items-center gap-2.5 rounded-full border border-[#20202a] bg-[#0b0b0f] py-1.5 pr-2 pl-1.5 text-left text-white shadow-[0_10px_30px_rgba(0,0,0,0.45)] transition-transform active:scale-95"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
        @click="openSyncedWallpaper"
      >
        <img
          v-if="resolveImageSrc(pick(notify.syncToast.value.item, screenRatio).url)"
          :src="resolveImageSrc(pick(notify.syncToast.value.item, screenRatio).url)"
          :alt="notify.syncToast.value.item.title"
          class="h-8 w-8 shrink-0 rounded-full border border-white/15 object-cover"
        />
        <div class="min-w-0 flex-1 pr-1">
          <p class="truncate font-display text-xs font-semibold leading-tight text-white">
            {{ notify.syncToast.value.item.title }}
          </p>
          <p
            class="mt-0.5 truncate text-[10px] font-medium uppercase tracking-[0.07em] text-white/60"
          >
            {{ notify.syncToast.value.sourceDeviceName }} ·
            {{ notify.syncToast.value.item.resolution }}
          </p>
        </div>
        <span
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-white"
          aria-hidden="true"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            class="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        </span>
      </button>
    </Transition>

    <!-- Dynamic Island TOTP Pairing Code toast -->
    <Transition
      enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <button
        v-if="notify.pinToast.value && !notify.syncToast.value && !notify.progressToast.value"
        type="button"
        role="status"
        class="fixed left-1/2 z-50 flex w-fit max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 cursor-pointer items-center gap-3 rounded-full border border-[#20202a] bg-[#0b0b0f] py-1.5 pr-2 pl-4 text-left text-white shadow-[0_10px_30px_rgba(0,0,0,0.45)] transition-transform active:scale-95"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
        @click="copyPinToast"
      >
        <div class="min-w-0">
          <p class="font-mono text-sm font-semibold leading-tight tracking-[0.18em] text-white">
            {{ formatPin(notify.pinToast.value.pin) }}
          </p>
          <p class="mt-0.5 text-[10px] font-medium uppercase tracking-[0.08em] text-white/60">
            TOTP · {{ notify.pinToast.value.ttl }}s left · Tap to copy
          </p>
        </div>
        <span
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-white"
          aria-hidden="true"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            class="h-3.5 w-3.5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </span>
      </button>
    </Transition>

    <!-- Dynamic Island toast when a device has to be paired again -->
    <Transition
      enter-active-class="transition duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-200 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <div
        v-if="
          notify.pairingToast.value &&
          !notify.syncToast.value &&
          !notify.pinToast.value &&
          !(notify.progressToast.value && route.name !== 'preview')
        "
        role="alert"
        class="fixed left-1/2 z-50 flex w-max max-w-[min(26rem,calc(100vw-2rem))] -translate-x-1/2 items-center gap-3 rounded-[22px] border border-danger/60 bg-[#0b0b0f] py-1.5 pr-1.5 pl-4 text-white shadow-[0_10px_30px_rgba(0,0,0,0.45)]"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
      >
        <div class="min-w-0">
          <p class="font-display text-xs font-semibold leading-tight text-white">
            {{
              notify.pairingToast.value.removed
                ? `${notify.pairingToast.value.name} ended the pairing`
                : `${notify.pairingToast.value.name} needs pairing again`
            }}
          </p>
          <p class="mt-0.5 text-[11px] leading-snug text-white/70">
            {{
              notify.pairingToast.value.missed
                ? `It did not get “${notify.pairingToast.value.missed}”.`
                : 'Wallpapers no longer reach it.'
            }}
          </p>
        </div>
        <button
          type="button"
          class="shrink-0 cursor-pointer rounded-full bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
          @click="pairAgain"
        >
          Pair again
        </button>
      </div>
    </Transition>

    <!-- Dynamic Island status / error toast -->
    <Transition
      enter-active-class="transition duration-250 ease-[cubic-bezier(0.22,1,0.36,1)]"
      enter-from-class="scale-75 -translate-y-4 opacity-0"
      enter-to-class="scale-100 translate-y-0 opacity-100"
      leave-active-class="transition duration-150 ease-in"
      leave-from-class="scale-100 translate-y-0 opacity-100"
      leave-to-class="scale-75 -translate-y-4 opacity-0"
    >
      <div
        v-if="
          notify.toastMessage.value &&
          !notify.pairingToast.value &&
          !notify.syncToast.value &&
          !notify.pinToast.value &&
          !notify.progressToast.value &&
          !(updater.showToast.value && updater.isReadyToInstall.value)
        "
        role="status"
        class="fixed left-1/2 z-50 max-w-[min(22rem,calc(100vw-2rem))] -translate-x-1/2 break-words rounded-full border px-4 py-2 text-center text-xs font-medium leading-snug shadow-[0_10px_28px_rgba(0,0,0,0.32)]"
        :style="{ top: 'calc(env(safe-area-inset-top, 0px) + var(--mf-titlebar-h) + 0.65rem)' }"
        :class="
          notify.toastType.value === 'error'
            ? 'border-danger/60 bg-[#0b0b0f] text-red-200'
            : 'border-[#20202a] bg-[#0b0b0f] text-white'
        "
      >
        {{ notify.toastMessage.value }}
      </div>
    </Transition>
  </div>
</template>