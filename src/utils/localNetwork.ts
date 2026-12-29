import { ref } from 'vue'

declare global {
  interface Window {
    /** Added by `MainActivity.kt` on Android. */
    MFrameAndroid?: {
      setImmersive(on: boolean): void
      /** Whether Android 17 or later keeps this app from reaching other devices. */
      isLocalNetworkBlocked?(): boolean
      /** Shows Android's question, or its settings once it no longer asks. */
      askLocalNetwork?(): void
    }
  }
}

/** Whether the phone does not let MFrame reach other devices. Always false elsewhere. */
export const localNetworkBlocked = ref(false)

export function checkLocalNetwork() {
  localNetworkBlocked.value = window.MFrameAndroid?.isLocalNetworkBlocked?.() ?? false
}

export function askLocalNetwork() {
  window.MFrameAndroid?.askLocalNetwork?.()
}