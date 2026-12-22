import { computed, watchEffect } from 'vue'
import { useColorMode, useCycleList, usePreferredDark } from '@vueuse/core'

export type ThemeMode = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'mframe-theme-mode'

const colorMode = useColorMode<'light' | 'dark'>({
  selector: 'html',
  attribute: 'class',
  initialValue: 'auto',
  storageKey: STORAGE_KEY,
  modes: {
    light: '',
    dark: 'dark',
  },
})

const prefersDark = usePreferredDark()

const mode = computed<ThemeMode>({
  get: () => (colorMode.store.value === 'auto' ? 'system' : colorMode.store.value),
  set: (next) => {
    colorMode.store.value = next === 'system' ? 'auto' : next
  },
})

const isDark = computed(
  () => mode.value === 'dark' || (mode.value === 'system' && prefersDark.value),
)

let metaSyncInitialized = false

export function initDarkMode() {
  if (metaSyncInitialized || typeof document === 'undefined') return
  metaSyncInitialized = true

  watchEffect(() => {
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) {
      meta.setAttribute('content', isDark.value ? '#0b0b0f' : '#f3f3f6')
    }
  })
}

/**
 * Manages MFrame theme mode (`system` | `light` | `dark`) using VueUse.
 * Syncs the `dark` class on `<html>`, persists in `localStorage`, and updates `<meta name="theme-color">`.
 */
export function useDarkMode() {
  initDarkMode()

  const { next: nextMode } = useCycleList<ThemeMode>(['system', 'light', 'dark'], {
    initialValue: mode,
  })

  function setMode(next: ThemeMode) {
    mode.value = next
  }

  function cycleMode() {
    mode.value = nextMode()
  }

  function toggleDark() {
    mode.value = isDark.value ? 'light' : 'dark'
  }

  return {
    mode,
    isDark,
    setMode,
    cycleMode,
    toggleDark,
  }
}