import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import DevicesView from '@/views/DevicesView.vue'
import App from '@/App.vue'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import type { AppSnapshot, DiscoveredPeer } from '@/types/app'

// It loads the logo by address, which only works in the app.
vi.mock('@/components/WindowTitlebar.vue', () => ({ default: { template: '<div />' } }))

const peer = (more: Partial<DiscoveredPeer>): DiscoveredPeer => ({
  deviceId: 'phone',
  name: 'My phone',
  platform: 'android',
  host: '192.168.1.9',
  port: 47831,
  paired: false,
  online: true,
  lastSeenMs: 0,
  ...more,
})
const withPeers = (...peers: DiscoveredPeer[]) =>
  ({ platform: 'windows', peers }) as unknown as AppSnapshot

async function open(path: string) {
  const pinia = createPinia()
  const page = { template: '<div />' }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'collections', component: page },
      { path: '/devices', name: 'devices', component: DevicesView },
      { path: '/settings', name: 'settings', component: page },
    ],
  })
  await router.push(path)
  const plugins = { plugins: [pinia, router], stubs: { QrPairPanel: true, transition: false } }
  return { store: useWallpaperStore(pinia), router, global: plugins }
}

afterEach(() => useAppNotification().dismissPairingToast())

describe('a device that has to be paired again', () => {
  it('is not counted as paired or online, and can be paired or removed', async () => {
    const { store, global } = await open('/devices?pair=phone')
    store.snapshot = withPeers(peer({ needsPairing: true }), peer({ deviceId: 'b', paired: true }))
    expect([store.pairedCount, store.onlineCount, store.lostPeers.length]).toEqual([1, 1, 1])

    const unpair = vi.spyOn(store, 'unpair').mockResolvedValue()
    const pair = vi.spyOn(store, 'pair').mockResolvedValue(true)
    const wrapper = mount(DevicesView, { global })
    expect(wrapper.text()).toContain('Needs pairing again')
    // The link opens the field for the code at once.
    expect(wrapper.find('.expand-panel').attributes('data-open')).toBe('true')
    await wrapper.find('input[placeholder="6-digit OTP"]').setValue('123456')
    const button = (name: string) => wrapper.findAll('button').find((b) => b.text() === name)!
    await button('Connect').trigger('click')
    expect(pair).toHaveBeenCalledWith('192.168.1.9', 47831, '123456')
    await button('Remove').trigger('click')
    expect(unpair).toHaveBeenCalledWith('phone')
    wrapper.unmount()
  })

  it('is named with the wallpaper it missed, and one tap leads to pairing', async () => {
    const { store, router, global } = await open('/')
    vi.spyOn(store, 'init').mockResolvedValue()
    const wrapper = mount(App, { global })
    const lost = { deviceId: 'phone', name: 'My phone', removed: false }
    useAppNotification().showPairingToast({ ...lost, missed: 'Deep Teal Peaks' })
    await flushPromises()
    const alert = wrapper.find('[role="alert"]')
    expect(alert.text()).toContain('My phone needs pairing again')
    expect(alert.text()).toContain('It did not get “Deep Teal Peaks”.')

    useAppNotification().showPairingToast({ ...lost, missed: null, removed: true })
    await flushPromises()
    expect(wrapper.find('[role="alert"]').text()).toContain('My phone ended the pairing')
    await wrapper.find('[role="alert"] button').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/devices?pair=phone')
    wrapper.unmount()
  })
})