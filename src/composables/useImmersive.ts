import { getCurrentWindow } from '@tauri-apps/api/window'
import { isTauriRuntime } from '@/services/native'

declare global {
  interface Window {
    /** Added by `MainActivity.kt` on Android. */
    MFrameAndroid?: { setImmersive(on: boolean): void }
  }
}

async function keepScreenAwake(): Promise<() => Promise<void>> {
  try {
    const lock = await navigator.wakeLock?.request('screen')
    return async () => {
      await lock?.release()
    }
  } catch {
    return async () => {}
  }
}

async function hideChrome(): Promise<() => Promise<void>> {
  const android = window.MFrameAndroid
  if (android) {
    android.setImmersive(true)
    return async () => android.setImmersive(false)
  }

  if (isTauriRuntime()) {
    const appWindow = getCurrentWindow()
    const wasFullscreen = await appWindow.isFullscreen()
    if (!wasFullscreen) await appWindow.setFullscreen(true)
    return async () => {
      if (!wasFullscreen) await appWindow.setFullscreen(false)
    }
  }

  await document.documentElement.requestFullscreen?.()
  return async () => {
    if (document.fullscreenElement) await document.exitFullscreen()
  }
}

/** Hides system chrome and keeps the screen on. Returns a function that undoes both. */
export async function enterImmersive(): Promise<() => Promise<void>> {
  // Fullscreen first: browsers only allow it right after a user gesture.
  const restoreChrome = await hideChrome().catch(() => async () => {})
  const releaseWake = await keepScreenAwake()
  return async () => {
    await Promise.allSettled([restoreChrome(), releaseWake()])
  }
}