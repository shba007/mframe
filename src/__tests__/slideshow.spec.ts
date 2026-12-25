import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import SlideshowOverlay from '@/components/SlideshowOverlay.vue'

vi.mock('@/composables/useImmersive', () => ({
  enterImmersive: async () => async () => {},
}))

const missing = new Set<string>()

class FakeImage {
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  naturalWidth = 1600
  naturalHeight = 900
  private current = ''
  getAttribute() {
    return this.current
  }
  set src(value: string) {
    this.current = value
    queueMicrotask(() => (missing.has(value) ? this.onerror?.() : this.onload?.()))
  }
}

const item = {
  id: 'dual',
  title: 'Dual',
  author: 'Test',
  resolution: '4K',
  category: 'Test',
  url: '/store/original.jpg',
  variants: { landscape: '/store/wide.jpg', portrait: '/store/tall.jpg' },
}

async function resize(width: number, height: number) {
  window.innerWidth = width
  window.innerHeight = height
  Object.defineProperty(window, 'screen', { value: { width, height }, configurable: true })
  window.dispatchEvent(new Event('resize'))
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function start(props = {}, transition = true) {
  return mount(SlideshowOverlay, {
    props: { items: [item], startId: item.id, ...props },
    global: { stubs: { teleport: true, transition } },
  })
}

describe('SlideshowOverlay', () => {
  beforeEach(() => {
    missing.clear()
    vi.stubGlobal('Image', FakeImage)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('shows the variant for the screen shape and swaps it on rotation', async () => {
    await resize(400, 800)
    const wrapper = start()
    await resize(400, 800)
    expect(wrapper.get('img').attributes('src')).toBe('/store/tall.jpg')

    await resize(800, 400)
    expect(wrapper.get('img').attributes('src')).toBe('/store/wide.jpg')
    wrapper.unmount()
  })

  it('falls back to the original when the fitting variant cannot load', async () => {
    missing.add('/store/tall.jpg')
    await resize(400, 800)
    const wrapper = start()
    await resize(400, 800)
    expect(wrapper.get('img').attributes('src')).toBe('/store/original.jpg')
    wrapper.unmount()
  })

  describe('with live items', () => {
    const live = {
      ...item,
      id: 'live',
      video: '/store/wide.mp4',
      portraitVideo: '/store/tall.mp4',
    }
    const other = { ...live, id: 'other', video: '/store/other.mp4', portraitVideo: undefined }
    const broken = new Set<string>()
    let playing: Set<HTMLVideoElement>
    let loaded: string[]

    beforeEach(() => {
      broken.clear()
      playing = new Set()
      loaded = []
      const video = HTMLMediaElement.prototype
      vi.spyOn(video, 'load').mockImplementation(function (this: HTMLMediaElement) {
        const src = this.getAttribute('src')
        if (!src) return
        loaded.push(src)
        queueMicrotask(() => this.dispatchEvent(new Event(broken.has(src) ? 'error' : 'canplay')))
      })
      vi.spyOn(video, 'play').mockImplementation(async function (this: HTMLMediaElement) {
        playing.add(this as HTMLVideoElement)
      })
      vi.spyOn(video, 'pause').mockImplementation(function (this: HTMLMediaElement) {
        playing.delete(this as HTMLVideoElement)
      })
    })
    afterEach(() => {
      vi.restoreAllMocks()
      vi.useRealTimers()
    })

    it('keeps the video playing, from the moment the preview was at', async () => {
      await resize(800, 400)
      const wrapper = start({ items: [live], startId: 'live', startTime: 3.5 })
      await resize(800, 400)
      const video = wrapper.get('video').element
      expect(video.getAttribute('src')).toBe('/store/wide.mp4')
      expect(video.currentTime).toBe(3.5)
      expect(playing.has(video)).toBe(true)

      await wrapper.get('[role="dialog"]').trigger('click')
      expect(wrapper.emitted('close')).toEqual([['live', 3.5]])
      wrapper.unmount()
      expect(playing.size).toBe(0)
      expect(video.getAttribute('src')).toBe(null)
    })

    it('shows the version that was chosen in the preview', async () => {
      await resize(800, 400)
      const choices = { live: { motion: 'static' as const, aspect: '9:20' } }
      const wrapper = start({ items: [live], startId: 'live', choices })
      await resize(800, 400)
      expect(wrapper.find('video').exists()).toBe(false)
      expect(wrapper.get('img').attributes('src')).toBe('/store/tall.jpg')
      wrapper.unmount()
    })

    it('plays the tall video on a tall screen', async () => {
      await resize(400, 800)
      const wrapper = start({ items: [live], startId: 'live' })
      await resize(400, 800)
      expect(wrapper.get('video').attributes('src')).toBe('/store/tall.mp4')
      wrapper.unmount()
    })

    it('loads the next video ahead but plays only the one on screen', async () => {
      await resize(800, 400)
      const wrapper = start({ items: [live, other], startId: 'live' }, false)
      await resize(800, 400)
      expect([...playing].map((v) => v.getAttribute('src'))).toEqual(['/store/wide.mp4'])
      expect(loaded).toContain('/store/other.mp4')
      const first = wrapper.get('video').element

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
      await resize(800, 400)
      await vi.waitFor(() => expect(first.parentElement).toBe(null))
      expect(wrapper.get('video').attributes('src')).toBe('/store/other.mp4')
      expect(playing.has(first)).toBe(false)
      wrapper.unmount()
      expect(playing.size).toBe(0)
    })

    it('swaps the video on rotation, also when the still stays the same', async () => {
      await resize(800, 400)
      const single = { ...live, variants: undefined }
      const wrapper = start({ items: [single], startId: 'live' })
      await resize(800, 400)
      wrapper.get('video').element.currentTime = 2
      await resize(400, 800)
      expect(wrapper.get('video').attributes('src')).toBe('/store/tall.mp4')
      expect(wrapper.get('video').element.currentTime).toBe(2)
      wrapper.unmount()
      expect(playing.size).toBe(0)
    })

    it('shows the still when the video cannot play', async () => {
      broken.add('/store/wide.mp4')
      await resize(800, 400)
      const wrapper = start({ items: [live], startId: 'live' })
      await resize(800, 400)
      expect(wrapper.find('video').exists()).toBe(false)
      expect(wrapper.get('img').attributes('src')).toBe('/store/wide.jpg')
      wrapper.unmount()
    })
  })
})