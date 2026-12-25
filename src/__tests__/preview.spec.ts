import { describe, expect, it, vi } from 'vite-plus/test'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import PreviewView from '@/views/PreviewView.vue'
import SlideshowOverlay from '@/components/SlideshowOverlay.vue'
import * as native from '@/services/native'
import { useWallpaperStore } from '@/stores/wallpaper'
import type { AppSnapshot } from '@/types/app'

async function resize(width: number, height: number) {
  window.innerWidth = width
  window.innerHeight = height
  Object.defineProperty(window, 'screen', { value: { width, height }, configurable: true })
  window.dispatchEvent(new Event('resize'))
  await nextTick()
}

describe('preview of a dual wallpaper', () => {
  it('shows the whole variant made for the window shape', async () => {
    const pinia = createPinia()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', name: 'collections', component: { template: '<div />' } }],
    })
    const store = useWallpaperStore(pinia)
    store.items = [
      {
        id: 'dual',
        title: 'Dual',
        author: 'Test',
        resolution: '4K',
        category: 'Test',
        url: '/store/original.jpg',
        variants: { landscape: '/store/wide.jpg', portrait: '/store/tall.jpg' },
      },
    ]
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false)
    await resize(1600, 900)
    const apply = vi.spyOn(store, 'applyItem').mockResolvedValue(undefined)
    const wrapper = mount(PreviewView, {
      props: { id: 'dual' },
      global: { plugins: [pinia, router], stubs: { teleport: true, transition: true } },
    })
    const picture = () => wrapper.find('img[alt="Dual"]')

    expect(picture().attributes('src')).toBe('/store/wide.jpg')
    expect(picture().classes()).toContain('object-contain')
    expect(wrapper.find('[data-testid="motion-badge"]').text()).toBe('Static')
    // The stage starts below the desktop title bar, so the picture is centred in view.
    expect(wrapper.find('.touch-pan-y').classes()).toContain('top-[var(--mf-titlebar-h)]')
    await resize(400, 900)
    expect(picture().attributes('src')).toBe('/store/tall.jpg')

    // Set wallpaper sits right after play and works with the details drawer closed.
    const actions = wrapper.findAll('button[aria-label]').map((b) => b.attributes('aria-label'))
    expect(actions.slice(actions.indexOf('Start slideshow'))).toEqual([
      'Start slideshow',
      'Set wallpaper',
      'Show details',
    ])
    await wrapper.find('button[aria-label="Set wallpaper"]').trigger('click')
    expect(apply).toHaveBeenCalledWith(store.items[0], expect.anything(), true)
    expect(wrapper.find('aside').exists()).toBe(false)
    wrapper.unmount()
  })

  it('plays the video whole and offers the other versions', async () => {
    const pinia = createPinia()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', name: 'collections', component: { template: '<div />' } }],
    })
    const store = useWallpaperStore(pinia)
    store.items = [
      {
        id: 'moving',
        title: 'Moving',
        author: 'Test',
        resolution: '4K',
        category: 'Test',
        url: '/store/still.jpg',
        video: '/store/loop.mp4',
      },
    ]
    store.snapshot = { platform: 'windows', peers: [] } as unknown as AppSnapshot
    await resize(1600, 900)
    const wrapper = mount(PreviewView, {
      props: { id: 'moving' },
      global: {
        plugins: [pinia, router],
        stubs: { teleport: true, transition: true, SlideshowOverlay: true },
      },
    })

    expect(wrapper.find('video').attributes('src')).toBe('/store/loop.mp4')
    expect(wrapper.find('img[alt="Moving"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="motion-badge"]').text()).toBe('Live')
    await resize(400, 900)
    expect(wrapper.find('video').classes()).toContain('object-contain')
    // The slideshow takes over where the preview is, and hands the moment back.
    const preview = wrapper.get('video').element
    const pause = vi.spyOn(preview, 'pause').mockReturnValue(undefined)
    const play = vi.spyOn(preview, 'play').mockResolvedValue(undefined)
    preview.currentTime = 4
    await wrapper.get('button[aria-label="Start slideshow"]').trigger('click')
    expect(pause).toHaveBeenCalled()
    const show = wrapper.getComponent(SlideshowOverlay)
    expect(show.props('startTime')).toBe(4)
    show.vm.$emit('close', 'moving', 6)
    await nextTick()
    expect(preview.currentTime).toBe(6)
    expect(play).toHaveBeenCalled()

    // Never cropped: a tall screen without a tall video shows the wide one whole.
    store.items = [{ ...store.items[0]!, variants: { portrait: '/store/tall.jpg' } }]
    await resize(401, 900)
    expect(wrapper.find('video').classes()).toContain('object-contain')

    // Choosing the still shows it, is remembered, and is what gets applied.
    await wrapper.get('button[aria-label="Show details"]').trigger('click')
    const chip = (name: string) => wrapper.findAll('aside button').find((b) => b.text() === name)!
    await chip('Static').trigger('click')
    expect(wrapper.find('video').exists()).toBe(false)
    expect(wrapper.get('img[alt="Moving"]').attributes('src')).toBe('/store/tall.jpg')
    expect(store.choiceOf('moving').motion).toBe('static')
    const apply = vi.spyOn(native, 'applyWallpaper')
    await store.applyItem(store.items[0]!, 'all', false)
    expect(apply.mock.calls[0]![0]).toMatchObject({
      video: null,
      variants: { portrait: '/store/tall.jpg' },
    })
    await chip('Live').trigger('click')

    store.items = [{ ...store.items[0]!, portraitVideo: '/store/tall.mp4' }]
    await nextTick()
    expect(wrapper.find('video').attributes('src')).toBe('/store/tall.mp4')
    expect(wrapper.find('video').classes()).toContain('object-contain')
    await resize(1600, 900)
    expect(wrapper.find('video').attributes('src')).toBe('/store/loop.mp4')
    wrapper.unmount()
  })
})