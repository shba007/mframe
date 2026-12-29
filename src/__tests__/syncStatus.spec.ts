import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { type VueWrapper, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import DevicesView from '@/views/DevicesView.vue'
import PreviewView from '@/views/PreviewView.vue'
import * as native from '@/services/native'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import { localNetworkBlocked } from '@/utils/localNetwork'
import { errorText } from '@/utils/errorText'
import { isPrivate } from '@/utils/privacy'
import { checkText, missedText } from '@/utils/syncResult'
import type { AppSnapshot, DeliveryOutcome, SyncResult, WallpaperItem } from '@/types/app'

const wallpaper = (id: string, more: Partial<WallpaperItem> = {}): WallpaperItem => ({
  id,
  title: id,
  author: 'Test',
  resolution: '4K',
  category: 'Nature',
  url: `/store/${id}.png`,
  ...more,
})
const snapshot = (more: Partial<AppSnapshot> = {}) =>
  ({
    platform: 'windows',
    settings: { deviceId: 'pc', deviceName: 'PC', registryUrls: [] },
    activeWallpaper: null,
    peers: [
      { deviceId: 'phone', name: 'Phone', platform: 'android', host: 'h', port: 1, paired: true },
    ],
    ...more,
  }) as unknown as AppSnapshot

const result = (...outcomes: DeliveryOutcome[]): SyncResult => ({
  title: 'Dunes',
  catchUp: false,
  devices: outcomes.map((outcome, n) => ({ deviceId: `${n}`, name: `Device ${n}`, outcome })),
})

function setUp() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const page = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/devices'].map((path) => ({ path, component: page })),
  })
  const global = { plugins: [pinia, router], stubs: { QrPairPanel: true, RouterLink: true } }
  return { store: useWallpaperStore(), global }
}

async function openDetails(wrapper: VueWrapper) {
  await wrapper.find('button[aria-label*="etails"]').trigger('click')
}

beforeEach(() => localStorage.clear())
afterEach(() => {
  vi.restoreAllMocks()
  delete window.MFrameAndroid
  localNetworkBlocked.value = false
})

describe('messages', () => {
  it('keep the reason that the native side gives as plain text', async () => {
    expect(errorText('Wrong or expired code.', 'Pairing failed')).toBe('Wrong or expired code.')
    expect(errorText(new Error('No'), 'x')).toBe('No')
    expect(errorText({ odd: 1 }, 'Pairing failed')).toBe('Pairing failed')

    const { store } = setUp()
    vi.spyOn(native, 'pairDevice').mockRejectedValue('No answer from 192.168.1.9.')
    expect(await store.pair('192.168.1.9', 1, '123456')).toBe(false)
    expect(useAppNotification().toastMessage.value).toBe('No answer from 192.168.1.9.')
  })

  it('name the devices that did not get a wallpaper, and what to do', () => {
    expect(missedText(result('synced', 'synced'))).toBe('')
    // That one has a message of its own.
    expect(missedText(result('synced', 'needs-pairing'))).toBe('')
    expect(missedText(result('synced', 'offline'))).toContain('Device 1 did not get “Dunes”.')
    expect(missedText(result('needs-update'))).toContain('Update MFrame there')
    expect(missedText(result('offline', 'failed'))).toContain('Device 0 and Device 1 did not get')
  })

  it('call a check a success only when every device answered', async () => {
    expect(checkText({ answered: ['A', 'B'], silent: [] })).toEqual({
      text: 'Up to date with A and B',
      ok: true,
    })
    expect(checkText({ answered: ['A'], silent: ['B'] }).ok).toBe(false)
    expect(checkText({ answered: ['A'], silent: ['B'] }).text).toContain('No answer from B')
    expect(checkText({ answered: [], silent: [] }).ok).toBe(false)

    const { store } = setUp()
    const check = { snapshot: snapshot(), answered: [], silent: ['Phone'] }
    vi.spyOn(native, 'syncNow').mockResolvedValue(check)
    await store.triggerSync()
    expect(useAppNotification().toastType.value).toBe('error')
  })
})

describe('an NSFW wallpaper', () => {
  it('is known by its own labels or its collection', () => {
    expect(isPrivate(wallpaper('dunes'))).toBe(false)
    expect(isPrivate(wallpaper('dunes', { tags: ['NSFW'] }))).toBe(true)
    expect(isPrivate(wallpaper('dunes'), ['D:/store/nsfw-local.json', ''])).toBe(true)
  })

  it('is sent only when that is chosen each time; the choice for others is remembered', async () => {
    const { store, global } = setUp()
    store.items = [wallpaper('dunes'), wallpaper('hidden', { tags: ['nsfw'] })]
    store.snapshot = snapshot()
    const apply = vi.spyOn(native, 'applyWallpaper').mockResolvedValue('')
    vi.spyOn(native, 'getAppSnapshot').mockResolvedValue(snapshot())
    const wrapper = mount(PreviewView, { global, props: { id: 'hidden' } })
    await openDetails(wrapper)
    const box = () => wrapper.find<HTMLInputElement>('input[type="checkbox"]')
    const sent = async () => {
      const button = wrapper.findAll('button').find((b) => /apply|set/i.test(b.text()))!
      await button.trigger('click')
      await flushPromises()
      useAppNotification().clearProgressToast()
      return apply.mock.lastCall!.slice(2)
    }
    expect(box().element.checked).toBe(false)
    expect(wrapper.text()).toContain('NSFW stays on this device')
    expect(await sent()).toEqual([false, true])
    await box().setValue(true)
    expect(await sent()).toEqual([true, true])
    // Chosen for that one time.
    expect(box().element.checked).toBe(false)
    await box().setValue(true)

    await wrapper.setProps({ id: 'dunes' })
    expect(box().element.checked).toBe(true)
    await box().setValue(false)
    expect(await sent()).toEqual([false, false])
    await wrapper.setProps({ id: 'hidden' })
    expect(box().element.checked).toBe(false)
    wrapper.unmount()

    const again = mount(PreviewView, { global, props: { id: 'dunes' } })
    await openDetails(again)
    expect(again.find<HTMLInputElement>('input[type="checkbox"]').element.checked).toBe(false)
    again.unmount()
  })
})

describe('the devices page', () => {
  it('lets devices pair while it is open, and tells what is wrong', async () => {
    vi.useFakeTimers()
    const { store, global } = setUp()
    const open = vi.spyOn(native, 'keepPairingOpen').mockResolvedValue()
    store.snapshot = snapshot({ serverProblem: 'Another program uses port 47831.' })
    const wrapper = mount(DevicesView, { global })
    expect(open).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(31_000)
    expect(open).toHaveBeenCalledTimes(3)
    expect(wrapper.text()).toContain('Another program uses port 47831.')
    expect(wrapper.text()).toContain('Offline. It catches up')
    store.deliveries = { phone: 'needs-update' }
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('Update MFrame there')
    wrapper.unmount()
    vi.advanceTimersByTime(60_000)
    expect(open).toHaveBeenCalledTimes(3)
    vi.useRealTimers()
  })

  it('asks for the network permission once by itself, then on a tap', async () => {
    const ask = vi.fn<() => void>()
    const isLocalNetworkBlocked = vi.fn<() => boolean>(() => true)
    window.MFrameAndroid = { setImmersive: () => {}, isLocalNetworkBlocked, askLocalNetwork: ask }
    const { store, global } = setUp()
    store.snapshot = snapshot({ platform: 'android' })
    const first = mount(DevicesView, { global })
    await flushPromises()
    first.unmount()
    const wrapper = mount(DevicesView, { global })
    await flushPromises()
    expect(ask).toHaveBeenCalledTimes(1)
    await wrapper.find('[role="alert"] button').trigger('click')
    expect(ask).toHaveBeenCalledTimes(2)

    // Allowed: the app looks for the other devices right away.
    const check = { snapshot: snapshot(), answered: ['Phone'], silent: [] }
    const sync = vi.spyOn(native, 'syncNow').mockResolvedValue(check)
    isLocalNetworkBlocked.mockReturnValue(false)
    await store.checkOnOpening()
    expect(sync).toHaveBeenCalledWith(true)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    // Coming back twice in a row is one look.
    await store.checkOnOpening()
    expect(sync).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })
})