import { computed, ref } from 'vue'
import { useIntervalFn, useTimeoutFn, useWebNotification } from '@vueuse/core'
import type { ActiveWallpaperState, PairingLost, WallpaperProgress } from '@/types/app'

export type ToastType = 'ok' | 'error'

export interface PinToastState {
  pin: string
  ttl: number
}

const toastMessage = ref<string | null>(null)
const toastType = ref<ToastType>('ok')
// Reasons take longer to read than "Settings saved".
const toastMs = computed(() => (toastType.value === 'error' ? 6500 : 3400))
const syncToast = ref<ActiveWallpaperState | null>(null)
const pinToast = ref<PinToastState | null>(null)
const pairingToast = ref<PairingLost | null>(null)
const progressToast = ref<WallpaperProgress | null>(null)
let lastNotifiedSyncTs = 0

let timersInitialized = false
let startProgressClearTimer = () => {}
let stopProgressClearTimer = () => {}
let startToastTimer = () => {}
let stopToastTimer = () => {}
let startSyncToastTimer = () => {}
let stopSyncToastTimer = () => {}
let startPairingToastTimer = () => {}
let stopPairingToastTimer = () => {}
let pausePinCountdown = () => {}
let resumePinCountdown = () => {}

function ensureTimers() {
  if (timersInitialized) return
  timersInitialized = true

  const progressTimer = useTimeoutFn(
    () => {
      progressToast.value = null
    },
    1100,
    { immediate: false },
  )
  startProgressClearTimer = progressTimer.start
  stopProgressClearTimer = progressTimer.stop

  const messageTimer = useTimeoutFn(
    () => {
      toastMessage.value = null
    },
    toastMs,
    { immediate: false },
  )
  startToastTimer = messageTimer.start
  stopToastTimer = messageTimer.stop

  const syncTimer = useTimeoutFn(
    () => {
      syncToast.value = null
    },
    4200,
    { immediate: false },
  )
  startSyncToastTimer = syncTimer.start
  stopSyncToastTimer = syncTimer.stop

  // Longer than the others: there is something to do.
  const pairingTimer = useTimeoutFn(
    () => {
      pairingToast.value = null
    },
    12000,
    { immediate: false },
  )
  startPairingToastTimer = pairingTimer.start
  stopPairingToastTimer = pairingTimer.stop

  const pinInterval = useIntervalFn(
    () => {
      if (!pinToast.value) {
        pausePinCountdown()
        return
      }
      if (pinToast.value.ttl <= 1) {
        pinToast.value = null
        pausePinCountdown()
      } else {
        pinToast.value = { ...pinToast.value, ttl: pinToast.value.ttl - 1 }
      }
    },
    1000,
    { immediate: false },
  )
  pausePinCountdown = pinInterval.pause
  resumePinCountdown = pinInterval.resume
}

/**
 * Centralized notification manager for MFrame's Dynamic Island toasts
 * (status/error, peer sync, TOTP pairing code, background progress) and
 * optional Web Notifications via VueUse.
 */
export function useAppNotification() {
  ensureTimers()

  const { isSupported: webNotificationsSupported, show: showNativeWebNotification } =
    useWebNotification({
      title: 'MFrame',
      body: 'Wallpaper updated',
      icon: '/pwa/pwa-192x192.png',
      dir: 'auto',
      lang: 'en',
      renotify: true,
      tag: 'mframe-notification',
    })

  function showToast(message: string, type: ToastType = 'ok') {
    toastMessage.value = message
    toastType.value = type
    stopToastTimer()
    startToastTimer()
  }

  function showSyncToast(state: ActiveWallpaperState) {
    if (state.timestamp <= lastNotifiedSyncTs) return
    lastNotifiedSyncTs = state.timestamp
    syncToast.value = state
    stopSyncToastTimer()
    startSyncToastTimer()
  }

  function markSyncSeen(timestamp: number) {
    lastNotifiedSyncTs = Math.max(lastNotifiedSyncTs, timestamp)
  }

  function dismissSyncToast() {
    stopSyncToastTimer()
    syncToast.value = null
  }

  function showPairingToast(lost: PairingLost) {
    pairingToast.value = lost
    stopPairingToastTimer()
    startPairingToastTimer()
  }

  function dismissPairingToast() {
    stopPairingToastTimer()
    pairingToast.value = null
  }

  function showPinToast(pin: string, ttl: number) {
    pinToast.value = { pin, ttl: Math.max(1, ttl) }
    pausePinCountdown()
    resumePinCountdown()
  }

  function dismissPinToast() {
    pausePinCountdown()
    pinToast.value = null
  }

  function updateProgressToast(progress: WallpaperProgress) {
    progressToast.value = progress
    stopProgressClearTimer()
    if (progress.progress >= 100) {
      startProgressClearTimer()
    }
  }

  function clearProgressToast() {
    stopProgressClearTimer()
    progressToast.value = null
  }

  return {
    toastMessage,
    toastType,
    syncToast,
    pinToast,
    pairingToast,
    progressToast,
    webNotificationsSupported,
    showNativeWebNotification,
    showToast,
    showSyncToast,
    markSyncSeen,
    dismissSyncToast,
    showPairingToast,
    dismissPairingToast,
    showPinToast,
    dismissPinToast,
    updateProgressToast,
    clearProgressToast,
  }
}