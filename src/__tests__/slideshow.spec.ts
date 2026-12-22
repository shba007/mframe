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
  window.dispatchEvent(new Event('resize'))
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function start() {
  return mount(SlideshowOverlay, {
    props: { items: [item], startId: item.id },
    global: { stubs: { teleport: true, transition: true } },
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
})