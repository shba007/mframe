import { computed, ref, watch } from 'vue'
import { useIntervalFn } from '@vueuse/core'
import { getVersion } from '@tauri-apps/api/app'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import {
  checkAndroidUpdate,
  installAndroidUpdate,
  isTauriRuntime,
  onUpdateProgress,
} from '@/services/native'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'

const PENDING_UPDATE_KEY = 'mframe-pending-update-version'
/** The desktop app can run in the tray for weeks, so a check at launch is not enough. */
const CHECK_EVERY = 6 * 60 * 60 * 1000

// Shared, so that Settings and the update message show the same.
const currentVersion = ref<string | null>(null)
const isChecking = ref(false)
const isDownloading = ref(false)
const isReadyToInstall = ref(false)
const isApplying = ref(false)
const showToast = ref(false)
const progress = ref(0)
const error = ref<string | null>(null)
const version = ref<string | null>(null)
/** Android only: the download starts when the user asks for it. */
const downloadSize = ref(0)
let pendingUpdate: Update | null = null

/**
 * Finds new versions at launch and every few hours.
 *
 * Desktop downloads them silently and installs on Apply, or at the next launch after Later.
 * Android first says that there is one. It downloads on Update and opens Android's installer,
 * because only the user can confirm an installation there.
 */
export function useAppUpdater(options: { checkOnStartup?: boolean } = {}) {
  const store = useWallpaperStore()
  const notify = useAppNotification()

  const isAndroid = computed(() => store.platform === 'android')
  const isSupported = () =>
    isTauriRuntime() && store.isPlatformLoaded && (store.isDesktop || isAndroid.value)

  async function applyDesktop() {
    if (!pendingUpdate) return
    // Before installing: on Windows that ends the app, and a failed update must not be
    // tried again at every launch.
    localStorage.removeItem(PENDING_UPDATE_KEY)
    await pendingUpdate.install()
    await relaunch()
  }

  async function applyAndroid() {
    progress.value = 0
    const stop = await onUpdateProgress((percent) => (progress.value = percent))
    try {
      await installAndroidUpdate()
    } finally {
      stop()
    }
  }

  async function applyUpdate() {
    if (isApplying.value) return
    isApplying.value = true
    error.value = null
    try {
      await (isAndroid.value ? applyAndroid() : applyDesktop())
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      showToast.value = false
      notify.showToast(`Update: ${error.value}`, 'error')
    } finally {
      isApplying.value = false
    }
  }

  function dismissToast() {
    showToast.value = false
    if (version.value && !isAndroid.value) {
      localStorage.setItem(PENDING_UPDATE_KEY, version.value)
    }
  }

  async function downloadDesktop(update: Update) {
    isDownloading.value = true
    progress.value = 0
    let downloaded = 0
    let total = 0
    await update.download((event) => {
      if (event.event === 'Started') total = event.data.contentLength ?? 0
      else if (event.event === 'Progress') {
        downloaded += event.data.chunkLength
        if (total > 0) progress.value = Math.round((downloaded / total) * 100)
      } else progress.value = 100
    })
  }

  /** Resolves to whether there is a new version, or null if that could not be found out. */
  async function checkForUpdate(atLaunch = false): Promise<boolean | null> {
    if (!isSupported() || isChecking.value || isApplying.value) return null
    isChecking.value = true
    error.value = null
    try {
      const update = isAndroid.value ? await checkAndroidUpdate() : await check()
      if (!update) {
        pendingUpdate = null
        isReadyToInstall.value = false
        showToast.value = false
        return false
      }
      if (isReadyToInstall.value && version.value === update.version) {
        showToast.value = true
        return true
      }
      if ('download' in update) {
        await downloadDesktop(update)
        pendingUpdate = update
      } else {
        downloadSize.value = update.size
      }
      version.value = update.version
      isReadyToInstall.value = true
      if (atLaunch && localStorage.getItem(PENDING_UPDATE_KEY) === update.version) {
        await applyUpdate()
      } else {
        showToast.value = true
      }
      return true
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err)
      return null
    } finally {
      isChecking.value = false
      isDownloading.value = false
    }
  }

  if (options.checkOnStartup) {
    const { resume } = useIntervalFn(() => void checkForUpdate(), CHECK_EVERY, {
      immediate: false,
    })
    // The platform is known once the native snapshot is there.
    watch(
      () => store.isPlatformLoaded,
      async (loaded) => {
        if (!loaded || !isSupported()) return
        resume()
        currentVersion.value = await getVersion().catch(() => null)
        await checkForUpdate(true)
      },
      { immediate: true },
    )
  }

  return {
    isAndroid,
    currentVersion,
    isChecking,
    isDownloading,
    isReadyToInstall,
    isApplying,
    showToast,
    progress,
    error,
    version,
    downloadSize,
    checkForUpdate,
    applyUpdate,
    dismissToast,
  }
}