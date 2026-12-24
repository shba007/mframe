export type WallpaperOrientation = 'landscape' | 'portrait' | 'universal'

export interface WallpaperVariants {
  landscape?: string | null
  portrait?: string | null
}

export interface WallpaperItem {
  id: string
  title: string
  author: string
  resolution: string
  category: string
  url: string
  orientation?: WallpaperOrientation | null
  variants?: WallpaperVariants | null
  dimensions?: string | null
  tags?: string[]
  palette?: string[]
  sha256?: string | null
  /** A looping MP4 or WebM shown in place of the still image. */
  video?: string | null
  /** The same loop composed for a phone's screen. Phones play `video` without it. */
  portraitVideo?: string | null
}

export interface WallpaperRegistry {
  version: string
  name: string
  /** Inline SVG markup for the collection's tab. Drawn as a single-colour mask. */
  icon?: string | null
  updatedAt: string
  items: WallpaperItem[]
}

export interface ActiveWallpaperState {
  item: WallpaperItem
  timestamp: number
  applyAtMs?: number | null
  sourceDeviceId: string
  sourceDeviceName: string
  target: string
}

export interface DiscoveredPeer {
  deviceId: string
  name: string
  platform: string
  host: string
  port: number
  paired: boolean
  online: boolean
  lastSeenMs: number
}

export interface AppSettings {
  deviceId: string
  deviceName: string
  registryUrls: string[]
  autoApply: boolean
  defaultRemoteTarget: string
}

export interface RegistryStatus {
  icon?: string | null
  url: string
  name: string
  count: number
  error: string | null
}

export interface AppSnapshot {
  settings: AppSettings
  platform: string
  host: string
  port: number
  pairingPin: string
  pairingPinTtl: number
  activeWallpaper: ActiveWallpaperState | null
  peers: DiscoveredPeer[]
}

export interface WallpaperProgress {
  id?: string | null
  title: string
  stage: string
  progress: number
}

export type ApplyTarget = 'all' | 'primary' | 'home' | 'lock' | 'both'