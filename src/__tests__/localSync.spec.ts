import { describe, expect, it, vi } from 'vite-plus/test'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import PreviewView from '@/views/PreviewView.vue'
import { useWallpaperStore } from '@/stores/wallpaper'
import { resolveImageSrc } from '@/services/native'
import type { WallpaperItem } from '@/types/app'

const localItem: WallpaperItem = {
  id: 'shore',
  title: 'Shore',
  author: 'Test',
  resolution: '4K',
  category: 'Nature',
  url: 'D:\\walls\\shore-wide.jpg',
  variants: { landscape: 'D:\\walls\\shore-wide.jpg', portrait: 'D:\\walls\\shore-tall.jpg' },
}

describe('syncing a local file', () => {
  it('leaves peer sync on and pushes the item to paired devices', async () => {
    const pinia = createPinia()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'collections', component: { template: '<div />' } },
        { path: '/wallpaper/:id', name: 'preview', component: PreviewView },
      ],
    })
    const store = useWallpaperStore(pinia)
    const apply = vi.spyOn(store, 'applyItem').mockResolvedValue()
    store.items = [localItem]

    const wrapper = mount(PreviewView, {
      props: { id: localItem.id },
      global: { plugins: [pinia, router], stubs: { teleport: true } },
    })
    await wrapper.find('button[aria-label="Show details"]').trigger('click')
    await flushPromises()

    const checkbox = wrapper.find('input[type="checkbox"]')
    expect(checkbox.attributes('disabled')).toBeUndefined()
    expect((checkbox.element as HTMLInputElement).checked).toBe(true)
    expect(wrapper.text()).toContain('No paired devices yet.')
    expect(wrapper.text()).not.toContain('this device only')

    const setWallpaper = wrapper.findAll('button').find((b) => b.text() === 'Set wallpaper')
    await setWallpaper!.trigger('click')
    expect(apply).toHaveBeenCalledWith(localItem, expect.any(String), true)
    wrapper.unmount()
  })

  it('has no image source for a file that is still on a paired device', () => {
    expect(resolveImageSrc('mframe-peer:1700000000000:portrait')).toBe('')
    expect(resolveImageSrc('https://example.com/a.jpg')).toBe('https://example.com/a.jpg')
  })
})