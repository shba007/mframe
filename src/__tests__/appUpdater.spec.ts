import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  check: vi.fn<() => Promise<unknown>>(),
  relaunch: vi.fn<() => Promise<unknown>>(),
  checkAndroidUpdate: vi.fn<() => Promise<unknown>>(),
  installAndroidUpdate: vi.fn<() => Promise<unknown>>(),
}))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '0.1.8' }))
vi.mock('@tauri-apps/plugin-updater', () => ({ check: mocks.check }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }))
vi.mock('@/services/native', async (original) => ({
  ...(await original<typeof import('@/services/native')>()),
  isTauriRuntime: () => true,
  checkAndroidUpdate: mocks.checkAndroidUpdate,
  installAndroidUpdate: mocks.installAndroidUpdate,
  onUpdateProgress: async () => () => {},
}))

const KEY = 'mframe-pending-update-version'

async function updaterOn(platform: string) {
  vi.resetModules()
  setActivePinia(createPinia())
  const { useWallpaperStore } = await import('@/stores/wallpaper')
  const { useAppUpdater } = await import('@/composables/useAppUpdater')
  useWallpaperStore().$patch({ snapshot: { platform } } as never)
  return useAppUpdater()
}

const desktopUpdate = () => ({
  version: '0.1.9',
  download: vi.fn<() => Promise<unknown>>(),
  install: vi.fn<() => Promise<unknown>>(),
})

describe('useAppUpdater', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('downloads a desktop update, and installs it only when asked', async () => {
    const update = desktopUpdate()
    mocks.check.mockResolvedValue(update)
    const updater = await updaterOn('windows')

    expect(await updater.checkForUpdate(true)).toBe(true)
    expect(update.download).toHaveBeenCalledOnce()
    expect(update.install).not.toHaveBeenCalled()
    expect(updater.showToast.value).toBe(true)

    await updater.applyUpdate()
    expect(update.install).toHaveBeenCalledOnce()
    expect(mocks.relaunch).toHaveBeenCalledOnce()
  })

  it('installs at the next launch after Later, and tries that once', async () => {
    mocks.check.mockResolvedValue(desktopUpdate())
    const before = await updaterOn('windows')
    await before.checkForUpdate(true)
    before.dismissToast()
    expect(localStorage.getItem(KEY)).toBe('0.1.9')

    const update = desktopUpdate()
    update.install.mockRejectedValue(new Error('no'))
    mocks.check.mockResolvedValue(update)
    await (await updaterOn('windows')).checkForUpdate(true)
    expect(update.install).toHaveBeenCalledOnce()
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('asks before downloading on Android', async () => {
    mocks.checkAndroidUpdate.mockResolvedValue({ version: '0.1.9', size: 80_000_000 })
    const updater = await updaterOn('android')
    await updater.checkForUpdate(true)
    expect(mocks.check).not.toHaveBeenCalled()
    expect(mocks.installAndroidUpdate).not.toHaveBeenCalled()
    expect(updater.showToast.value).toBe(true)
    await updater.applyUpdate()
    expect(mocks.installAndroidUpdate).toHaveBeenCalledOnce()
  })

  it('tells "none" from "could not check"', async () => {
    const updater = await updaterOn('android')
    mocks.checkAndroidUpdate.mockResolvedValue(null)
    expect(await updater.checkForUpdate()).toBe(false)
    mocks.checkAndroidUpdate.mockRejectedValue('offline')
    expect(await updater.checkForUpdate()).toBeNull()
    expect(updater.showToast.value).toBe(false)
  })
})