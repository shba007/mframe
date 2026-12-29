export type WallpaperOrientation = 'landscape' | 'portrait' | 'universal'

export interface WallpaperVariants {
  landscape?: string | null
  portrait?: string | null
}

export type Motion = 'live' | 'static'

/** One version of a wallpaper. */
export interface Variation {
  motion: Motion
  /** `real`, `pixel`, or any other style. */
  style: string
  /** The standard shape it counts as, such as `16:9`. `width` and `height` are exact. */
  aspect: string
  width: number
  height: number
  /** The still, or the poster of a live one. */
  url: string
  video?: string | null
  /** How it was made: `original`, `outpaint`, `trim`, `pixel`, `poster`, ... */
  origin?: string | null
}

/** What the user, or an item, asks for. What is missing follows the usual order. */
export interface VariationChoice {
  motion?: Motion | null
  style?: string | null
  /** Empty follows the screen. */
  aspect?: string | null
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
  /** Second registry format. The fields above then only serve older versions of the app. */
  variations?: Variation[]
  default?: VariationChoice | null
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
  /** It was paired but no longer accepts this device. Never together with `paired`. */
  needsPairing?: boolean
  lastSeenMs: number
}

/** A device that has to be paired again. */
export interface PairingLost {
  deviceId: string
  name: string
  /** The wallpaper picked here that did not reach it. */
  missed: string | null
  /** The other device ended the pairing itself. */
  removed: boolean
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
  /** Why other devices cannot reach this one, if they cannot. */
  serverProblem?: string | null
}

export type DeliveryOutcome = 'synced' | 'offline' | 'needs-pairing' | 'needs-update' | 'failed'

/** What became of a wallpaper that was sent to a paired device. */
export interface Delivery {
  deviceId: string
  name: string
  outcome: DeliveryOutcome
}

export interface SyncResult {
  title: string
  /** Sent again later to a device that had missed it. */
  catchUp: boolean
  devices: Delivery[]
}

/** What a look at the paired devices found, by name. */
export interface SyncCheck {
  snapshot: AppSnapshot
  answered: string[]
  silent: string[]
}

export interface WallpaperProgress {
  id?: string | null
  title: string
  stage: string
  progress: number
}

export type ApplyTarget = 'all' | 'primary' | 'home' | 'lock' | 'both'