import { ref, computed } from 'vue'
import { useLocalStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import type {
  AppSnapshot,
  DeliveryOutcome,
  RegistryStatus,
  VariationChoice,
  WallpaperItem,
} from '@/types/app'
import * as native from '@/services/native'
import type { Size } from '@/utils/aspectRatio'
import { forDevices } from '@/utils/variations'
import { errorText } from '@/utils/errorText'
import { isPrivate } from '@/utils/privacy'
import { checkText, missedText } from '@/utils/syncResult'
import { checkLocalNetwork, localNetworkBlocked } from '@/utils/localNetwork'
import { useAppNotification } from '@/composables/useAppNotification'

export const useWallpaperStore = defineStore('wallpaper', () => {
  const notifications = useAppNotification()

  const snapshot = ref<AppSnapshot | null>(null)
  const items = ref<WallpaperItem[]>([])
  const registryStatuses = ref<RegistryStatus[]>([])
  const loadingRegistry = ref(false)
  const registryError = ref<string | null>(null)
  const applying = ref(false)

  const activeWallpaper = computed(() => snapshot.value?.activeWallpaper ?? null)
  const platform = computed(() => snapshot.value?.platform ?? 'windows')
  const isPlatformLoaded = computed(() => snapshot.value !== null)
  const isDesktop = computed(() => {
    const p = snapshot.value?.platform
    return p === 'windows' || p === 'macos' || p === 'linux'
  })
  const registryUrls = computed(
    () => snapshot.value?.settings.registryUrls ?? native.DEFAULT_REGISTRY_URLS,
  )
  const pairedCount = computed(() => snapshot.value?.peers.filter((p) => p.paired).length ?? 0)
  const onlineCount = computed(
    () => snapshot.value?.peers.filter((p) => p.online && !p.needsPairing).length ?? 0,
  )
  const lostPeers = computed(() => snapshot.value?.peers.filter((p) => p.needsPairing) ?? [])

  // Shared by the gallery and the preview, so next/previous follows what is on screen.
  // A collection is one registry, keyed by its URL; `null` shows everything.
  const collectionFilter = ref<string | null>(null)
  const itemSources = ref<Record<string, string>>({})
  const collections = computed(() => registryStatuses.value.filter((entry) => entry.count > 0))
  const activeCollection = computed(() =>
    collections.value.some((entry) => entry.url === collectionFilter.value)
      ? collectionFilter.value
      : null,
  )
  const filteredItems = computed(() => {
    const url = activeCollection.value
    if (url === null) return items.value
    return items.value.filter((item) => itemSources.value[item.id] === url)
  })

  // Natural image sizes keyed by image src, filled in as images load.
  const imageSizes = ref<Record<string, Size>>({})

  function rememberImageSize(src: string, img: HTMLImageElement) {
    const { naturalWidth: width, naturalHeight: height } = img
    if (!width || !height) return
    const known = imageSizes.value[src]
    if (known?.width === width && known.height === height) return
    imageSizes.value = { ...imageSizes.value, [src]: { width, height } }
  }

  // The version the user chose for a wallpaper. Without one the best version is used.
  const choices = useLocalStorage<Record<string, VariationChoice>>('mframe-variations', {})
  const choiceOf = (id: string): VariationChoice => choices.value[id] ?? {}
  function choose(id: string, choice: VariationChoice) {
    choices.value = { ...choices.value, [id]: choice }
  }

  /** Whether it is NSFW, by its own labels or those of its collection. */
  function isPrivateItem(item: WallpaperItem): boolean {
    const url = itemSources.value[item.id] ?? ''
    const name = registryStatuses.value.find((entry) => entry.url === url)?.name ?? ''
    return isPrivate(item, [url, name])
  }

  // What became of the last wallpaper picked here, by device id.
  const deliveries = ref<Record<string, DeliveryOutcome>>({})

  let listenersReady = false

  function findById(id: string): WallpaperItem | undefined {
    return items.value.find((entry) => entry.id === id)
  }

  async function loadRegistries(urlsOverride?: string[]) {
    loadingRegistry.value = true
    registryError.value = null

    const targetUrls = Array.from(
      new Set(
        (urlsOverride ?? registryUrls.value).map((u) => u.trim()).filter((u) => u.length > 0),
      ),
    )

    const merged: WallpaperItem[] = []
    const seen = new Set<string>()
    const sources: Record<string, string> = {}
    const statuses: RegistryStatus[] = []
    let firstError: string | null = null

    const results = await Promise.allSettled(targetUrls.map((url) => native.fetchRegistry(url)))

    results.forEach((result, idx) => {
      const url = targetUrls[idx] ?? ''
      if (result.status === 'fulfilled') {
        const reg = result.value
        let addedCount = 0
        for (const item of reg.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id)
            sources[item.id] = url
            merged.push(item)
            addedCount++
          }
        }
        statuses.push({
          url,
          name: reg.name || url,
          icon: reg.icon,
          count: addedCount,
          error: null,
        })
      } else {
        const error = result.reason
        const message = errorText(error, 'Unable to load registry.')
        statuses.push({
          url,
          name: url,
          count: 0,
          error: message,
        })
        if (!firstError) firstError = `${url}: ${message}`
      }
    })

    items.value = merged
    itemSources.value = sources
    registryStatuses.value = statuses
    registryError.value = firstError
    if (firstError) {
      notifications.showToast(firstError, 'error')
    }

    loadingRegistry.value = false
  }

  async function init() {
    if (!listenersReady) {
      listenersReady = true
      await native.onSnapshotUpdated((next) => {
        const prevTs = snapshot.value?.activeWallpaper?.timestamp ?? 0
        snapshot.value = next
        const incoming = next.activeWallpaper
        if (
          incoming &&
          incoming.sourceDeviceId !== next.settings.deviceId &&
          incoming.timestamp > prevTs
        ) {
          notifications.showSyncToast(incoming)
        }
      })
      await native.onWallpaperSynced((state) => {
        notifications.showSyncToast(state)
      })
      await native.onPairingLost((lost) => {
        notifications.showPairingToast(lost)
      })
      await native.onSyncResult((result) => {
        const news = result.devices.map((d) => [d.deviceId, d.outcome] as const)
        deliveries.value = { ...deliveries.value, ...Object.fromEntries(news) }
        const missed = missedText(result)
        // Trying to catch up goes on in the background, and is no news every time.
        if (missed && !result.catchUp) notifications.showToast(missed, 'error')
      })
      await native.onWallpaperProgress((progress) => {
        notifications.updateProgressToast(progress)
      })
    }

    await native.reportScreen(window.screen.width, window.screen.height).catch(() => {})
    snapshot.value = await native.getAppSnapshot()
    if (snapshot.value?.activeWallpaper) {
      notifications.markSyncSeen(snapshot.value.activeWallpaper.timestamp)
    }
    await loadRegistries()
  }

  async function applyItem(picked: WallpaperItem, target: string, syncToPeers: boolean) {
    applying.value = true
    deliveries.value = {}
    const item = forDevices(picked, choiceOf(picked.id))
    try {
      const message = await native.applyWallpaper(item, target, syncToPeers, isPrivateItem(picked))
      snapshot.value = await native.getAppSnapshot()
      if (!native.isTauriRuntime() && snapshot.value) {
        snapshot.value.activeWallpaper = {
          item,
          timestamp: Date.now(),
          sourceDeviceId: snapshot.value.settings.deviceId,
          sourceDeviceName: snapshot.value.settings.deviceName,
          target,
        }
      }
      if (!notifications.progressToast.value) {
        notifications.showToast(message, 'ok')
      }
    } catch (error) {
      notifications.clearProgressToast()
      const message = errorText(error, 'Failed to apply wallpaper.')
      notifications.showToast(message, 'error')
    } finally {
      applying.value = false
    }
  }

  async function saveSettings(
    payload: {
      deviceName: string
      registryUrls: string[]
      autoApply: boolean
      defaultRemoteTarget: string
    },
    options?: { silent?: boolean },
  ) {
    try {
      const cleaned = Array.from(
        new Set(payload.registryUrls.map((u) => u.trim()).filter((u) => u.length > 0)),
      )
      const prevUrls = JSON.stringify(registryUrls.value)
      snapshot.value = await native.updateSettings({
        ...payload,
        registryUrls: cleaned,
      })
      if (!options?.silent) {
        notifications.showToast('Settings saved')
      }
      if (JSON.stringify(cleaned) !== prevUrls) {
        await loadRegistries(cleaned)
      }
    } catch (error) {
      notifications.showToast(errorText(error, 'Failed to save settings'), 'error')
    }
  }

  async function pair(host: string, port: number, pin: string) {
    try {
      snapshot.value = await native.pairDevice(host, port, pin)
      notifications.dismissPairingToast()
      notifications.showToast('Device paired successfully')
      return true
    } catch (error) {
      notifications.showToast(errorText(error, 'Pairing failed'), 'error')
      return false
    }
  }

  async function unpair(deviceId: string) {
    try {
      snapshot.value = await native.unpairDevice(deviceId)
      notifications.showToast('Device removed')
    } catch (error) {
      notifications.showToast(errorText(error, 'Failed to unpair device'), 'error')
    }
  }

  async function refreshSnapshot() {
    try {
      snapshot.value = await native.getAppSnapshot()
    } catch {
      // Ignore silent refresh failures during background TTL rollover.
    }
  }

  async function revealPin() {
    try {
      const snap = await native.getAppSnapshot()
      snapshot.value = snap
      notifications.showPinToast(snap.pairingPin, snap.pairingPinTtl || 30)
    } catch (error) {
      notifications.showToast(errorText(error, 'Failed to get pairing code'), 'error')
    }
  }

  async function rotatePin() {
    try {
      const snap = await native.regeneratePairingPin()
      snapshot.value = snap
      notifications.showPinToast(snap.pairingPin, snap.pairingPinTtl || 30)
    } catch (error) {
      notifications.showToast(errorText(error, 'Failed to rotate pairing secret'), 'error')
    }
  }

  // Android stops the app in the background, so it has to look for news when it is back.
  let lastCheck = Date.now()
  async function checkOnOpening() {
    const wasBlocked = localNetworkBlocked.value
    checkLocalNetwork()
    const isAllowedNow = wasBlocked && !localNetworkBlocked.value
    if (Date.now() - lastCheck < 5000 && !isAllowedNow) return
    lastCheck = Date.now()
    try {
      snapshot.value = (await native.syncNow(true)).snapshot
    } catch {
      // Nobody asked for it. The regular check follows.
    }
  }

  async function triggerSync() {
    try {
      const check = await native.syncNow()
      snapshot.value = check.snapshot
      const { text, ok } = checkText(check)
      notifications.showToast(text, ok ? 'ok' : 'error')
    } catch (error) {
      notifications.showToast(errorText(error, 'Sync failed'), 'error')
    }
  }

  return {
    snapshot,
    items,
    registryUrls,
    registryStatuses,
    loadingRegistry,
    registryError,
    applying,
    activeWallpaper,
    platform,
    isPlatformLoaded,
    isDesktop,
    pairedCount,
    lostPeers,
    onlineCount,
    collectionFilter,
    collections,
    activeCollection,
    filteredItems,
    imageSizes,
    rememberImageSize,
    choices,
    choiceOf,
    choose,
    findById,
    loadRegistries,
    init,
    applyItem,
    saveSettings,
    pair,
    unpair,
    refreshSnapshot,
    revealPin,
    rotatePin,
    triggerSync,
    checkOnOpening,
    isPrivateItem,
    deliveries,
  }
})