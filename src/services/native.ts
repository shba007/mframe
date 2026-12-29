import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { defu } from 'defu'
import { ofetch } from 'ofetch'
import { normalizeRegistry } from '@/utils/variations'
import type {
  ActiveWallpaperState,
  AppSnapshot,
  PairingLost,
  SyncCheck,
  SyncResult,
  WallpaperItem,
  WallpaperProgress,
  WallpaperRegistry,
} from '@/types/app'

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/** The bundled collections. `collections.rs` has the same list. */
export const DEFAULT_REGISTRY_URLS = ['nature', 'places', 'abstract', 'people'].map(
  (name) => `/store/${name}.json`,
)

const BROWSER_SETTINGS_KEY = 'mframe-browser-settings'

function loadBrowserSnapshot(): AppSnapshot {
  const fallback: AppSnapshot = {
    settings: {
      deviceId: 'browser-preview-device',
      deviceName: 'Browser Preview',
      registryUrls: [...DEFAULT_REGISTRY_URLS],
      autoApply: true,
      defaultRemoteTarget: 'both',
    },
    platform: 'windows',
    host: '127.0.0.1',
    port: 47831,
    pairingPin: '000000',
    pairingPinTtl: 30,
    activeWallpaper: null,
    peers: [],
  }

  if (typeof window === 'undefined') return fallback
  try {
    const raw = window.localStorage.getItem(BROWSER_SETTINGS_KEY)
    if (!raw) return fallback
    const saved = JSON.parse(raw) as Partial<AppSnapshot['settings']>
    const mergedSettings = defu(saved, fallback.settings)
    return {
      ...fallback,
      settings: {
        ...mergedSettings,
        registryUrls:
          Array.isArray(saved.registryUrls) && saved.registryUrls.length > 0
            ? saved.registryUrls
            : fallback.settings.registryUrls,
      },
    }
  } catch {
    return fallback
  }
}

export async function getAppSnapshot(): Promise<AppSnapshot> {
  if (!isTauriRuntime()) return loadBrowserSnapshot()
  return invoke<AppSnapshot>('get_app_snapshot')
}

export function stripQuotes(raw: string): string {
  const t = raw.trim()
  if (
    t.length >= 2 &&
    ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
  ) {
    return t.slice(1, -1)
  }
  return t
}

export function isLocalFilePath(raw: string): boolean {
  const trimmed = stripQuotes(raw)
  if (!trimmed) return false
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('http://') || lower.startsWith('https://')) return false
  if (lower.startsWith('file://')) return true
  if (trimmed.startsWith('/store/')) return false
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('/')
}

/** A file that lives on a paired device; only the native side can download it. */
export function isPeerFileUrl(url: string): boolean {
  return url.startsWith('mframe-peer:')
}

/**
 * Converts local filesystem paths / `file://` URIs into Tauri asset URLs so
 * images referenced by local registries render inside the WebView.
 */
export function resolveImageSrc(url: string): string {
  if (isPeerFileUrl(url)) return ''
  if (!isTauriRuntime()) return url
  const trimmed = stripQuotes(url)
  if (!isLocalFilePath(trimmed)) return trimmed
  if (trimmed.toLowerCase().startsWith('file://')) {
    try {
      const parsed = new URL(trimmed)
      let pathname = decodeURIComponent(parsed.pathname)
      if (/^\/[a-zA-Z]:/.test(pathname)) {
        pathname = pathname.slice(1)
      }
      return convertFileSrc(pathname)
    } catch {
      return trimmed
    }
  }
  return convertFileSrc(trimmed)
}

/** Tells the native side the screen's shape, so it takes the version made for it. */
export async function reportScreen(width: number, height: number): Promise<void> {
  if (isTauriRuntime() && width && height) await invoke('set_screen', { width, height })
}

export async function getStartup(): Promise<boolean> {
  if (!isTauriRuntime()) return false
  return invoke<boolean>('get_startup')
}

export async function setStartup(enabled: boolean): Promise<void> {
  if (isTauriRuntime()) await invoke('set_startup', { enabled })
}

export async function fetchRegistry(url: string): Promise<WallpaperRegistry> {
  const trimmed = stripQuotes(url)
  if (trimmed.startsWith('/store/') || !isTauriRuntime()) {
    const data = await ofetch<unknown>(trimmed)
    if (
      typeof data !== 'object' ||
      data === null ||
      !('items' in data) ||
      !Array.isArray((data as { items: unknown }).items)
    ) {
      throw new Error(`Registry "${trimmed}" not found or missing valid "items" array.`)
    }
    return normalizeRegistry(data as WallpaperRegistry)
  }
  return normalizeRegistry(await invoke<WallpaperRegistry>('fetch_registry', { url: trimmed }))
}

export async function applyWallpaper(
  item: WallpaperItem,
  target: string,
  syncToPeers: boolean,
  isPrivate: boolean,
): Promise<string> {
  if (!isTauriRuntime()) {
    return `Preview mode: selected "${item.title}" (${target}${syncToPeers ? ', sync enabled' : ''}). Run via Tauri to apply natively.`
  }
  return invoke<string>('apply_wallpaper', { item, target, syncToPeers, private: isPrivate })
}

export async function pairDevice(host: string, port: number, pin: string): Promise<AppSnapshot> {
  if (!isTauriRuntime()) {
    throw new Error('LAN pairing requires the native Tauri desktop/mobile runtime.')
  }
  return invoke<AppSnapshot>('pair_device', { host, port, pin })
}

export async function unpairDevice(deviceId: string): Promise<AppSnapshot> {
  if (!isTauriRuntime()) return loadBrowserSnapshot()
  return invoke<AppSnapshot>('unpair_device', { deviceId })
}

export async function updateSettings(payload: {
  deviceName: string
  registryUrls: string[]
  autoApply: boolean
  defaultRemoteTarget: string
}): Promise<AppSnapshot> {
  if (!isTauriRuntime()) {
    const current = loadBrowserSnapshot()
    const nextSettings = {
      ...current.settings,
      ...payload,
    }
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(BROWSER_SETTINGS_KEY, JSON.stringify(nextSettings))
    }
    return {
      ...current,
      settings: nextSettings,
    }
  }
  return invoke<AppSnapshot>('update_settings', payload)
}

export async function regeneratePairingPin(): Promise<AppSnapshot> {
  if (!isTauriRuntime()) {
    const pin = String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')
    const ttl = 30 - (Math.floor(Date.now() / 1000) % 30)
    return { ...loadBrowserSnapshot(), pairingPin: pin, pairingPinTtl: ttl }
  }
  return invoke<AppSnapshot>('regenerate_pairing_pin')
}

/** `opened`: the app just came to the front, and other devices may not know that it is back. */
export async function syncNow(opened = false): Promise<SyncCheck> {
  if (!isTauriRuntime()) return { snapshot: loadBrowserSnapshot(), answered: [], silent: [] }
  return invoke<SyncCheck>('sync_now', { opened })
}

/** Other devices can pair for the next minute. */
export async function keepPairingOpen(): Promise<void> {
  if (isTauriRuntime()) await invoke('keep_pairing_open')
}

export interface AndroidUpdate {
  version: string
  size: number
}

export async function checkAndroidUpdate(): Promise<AndroidUpdate | null> {
  return invoke<AndroidUpdate | null>('check_android_update')
}

/** Downloads the newest version and opens Android's installer, where the user confirms it. */
export async function installAndroidUpdate(): Promise<void> {
  return invoke('install_android_update')
}

export async function onUpdateProgress(handler: (percent: number) => void): Promise<UnlistenFn> {
  return listen<number>('app-update-progress', (event) => handler(event.payload))
}

export async function onSnapshotUpdated(
  handler: (snapshot: AppSnapshot) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null
  return listen<AppSnapshot>('app-snapshot-updated', (event) => handler(event.payload))
}

export async function onWallpaperSynced(
  handler: (state: ActiveWallpaperState) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null
  return listen<ActiveWallpaperState>('wallpaper-synced', (event) => handler(event.payload))
}

export async function onPairingLost(
  handler: (lost: PairingLost) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null
  return listen<PairingLost>('pairing-lost', (event) => handler(event.payload))
}

export async function onSyncResult(
  handler: (result: SyncResult) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null
  return listen<SyncResult>('sync-result', (event) => handler(event.payload))
}

export async function onWallpaperProgress(
  handler: (progress: WallpaperProgress) => void,
): Promise<UnlistenFn | null> {
  if (!isTauriRuntime()) return null
  return listen<WallpaperProgress>('wallpaper-progress', (event) => handler(event.payload))
}