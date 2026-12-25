import { describe, expect, it } from 'vite-plus/test'
import { mount } from '@vue/test-utils'
import VariationPicker from '@/components/VariationPicker.vue'
import {
  TALL,
  WIDE,
  change,
  forDevices,
  normalizeRegistry,
  options,
  pick,
  styleLabel,
  variationsOf,
} from '@/utils/variations'
import { nearestAspect } from '@/utils/aspects'
import type { Motion, Variation, WallpaperItem } from '@/types/app'

const version = (motion: Motion, style: string, aspect: string): Variation => ({
  motion,
  style,
  aspect,
  width: 0,
  height: 0,
  url: `${motion}-${style}-${aspect}`,
  ...(motion === 'live' ? { video: `${style}-${aspect}.mp4` } : {}),
})
const item = (...variations: Variation[]): WallpaperItem => ({
  id: 'lake',
  title: 'Lake',
  author: 'Test',
  resolution: '',
  category: 'Nature',
  url: '',
  variations,
})
const lake = item(
  version('static', 'real', '3:2'),
  version('static', 'real', '16:9'),
  version('static', 'real', '9:20'),
  version('static', 'pixel', '16:9'),
  version('live', 'pixel', '16:9'),
  version('live', 'real', '16:9'),
)

describe('picking a version', () => {
  it('prefers live, then real, then the shape closest to the screen', () => {
    expect(pick(lake, WIDE).url).toBe('live-real-16:9')
    expect(pick(lake, TALL, { motion: 'static' }).url).toBe('static-real-9:20')
    expect(pick(lake, 1.52, { motion: 'static' }).url).toBe('static-real-3:2')
    expect(pick(lake, WIDE, { style: 'pixel' }).url).toBe('live-pixel-16:9')
    // The item's own default beats that order, and the user's choice beats both.
    const own = { ...lake, default: { motion: 'static' as const, style: 'pixel' } }
    expect(pick(own, WIDE).url).toBe('static-pixel-16:9')
    expect(pick(own, WIDE, { motion: 'live', style: 'real' }).url).toBe('live-real-16:9')
    // A choice that no longer exists does no harm.
    expect(pick(lake, WIDE, { style: 'ink', aspect: '1:1' }).url).toBe('live-real-16:9')
  })

  it('uses the real size of a picture that has no standard shape', () => {
    expect(nearestAspect(3840, 2553)).toBe('3:2')
    expect(nearestAspect(1080, 2400)).toBe('9:20')
    expect(nearestAspect(2888, 3840)).toBe('3:4')
  })

  it('moves to the nearest version when a choice needs another change', () => {
    const live = { motion: 'live' as const, style: 'real', aspect: null }
    expect(change(lake, WIDE, live, 'aspect', '9:20')).toEqual({
      motion: 'static',
      style: 'real',
      aspect: '9:20',
    })
    expect(change(lake, WIDE, live, 'style', 'pixel')).toEqual({ ...live, style: 'pixel' })
    const tall = { motion: 'static' as const, style: 'real', aspect: '9:20' }
    expect(change(lake, WIDE, tall, 'motion', 'live').aspect).toBe('16:9')
    expect(change(lake, WIDE, tall, 'aspect', '')).toEqual({ ...tall, aspect: null })
    expect(change(lake, WIDE, tall, 'aspect', '21:9')).toBe(tall)
  })

  it('knows styles it has never heard of', () => {
    const sketch = item(version('static', 'pencil-sketch', '16:9'))
    expect(pick(sketch, WIDE).style).toBe('pencil-sketch')
    expect(styleLabel('pencil-sketch')).toBe('Pencil sketch')
    expect(options(sketch, WIDE, {}).style.map((s) => [s.label, s.exists])).toEqual([
      ['Real', false],
      ['Pixel art', false],
      ['Pencil sketch', true],
    ])
  })
})

describe('what devices get', () => {
  it('is every shape of the chosen look, with the older fields filled', () => {
    const sent = forDevices(lake, { motion: 'static' })
    expect(sent.variations?.map((v) => v.aspect)).toEqual(['3:2', '16:9', '9:20'])
    expect(sent).toMatchObject({
      url: 'static-real-16:9',
      variants: { landscape: 'static-real-16:9', portrait: 'static-real-9:20' },
      video: null,
    })
    const live = forDevices(lake)
    expect(live).toMatchObject({ video: 'real-16:9.mp4', portraitVideo: null })
    expect(live.variations).toHaveLength(1)
  })

  it('is one file when the shape is fixed', () => {
    const sent = forDevices(lake, { motion: 'static', aspect: '3:2' })
    expect(sent.variations).toHaveLength(1)
    expect(sent.variants).toEqual({ landscape: 'static-real-3:2', portrait: 'static-real-3:2' })
  })
})

describe('registries', () => {
  it('still reads the first format', () => {
    const old: WallpaperItem = {
      ...item(),
      variations: undefined,
      url: 'own.jpg',
      dimensions: '3840×2160',
    }
    expect(variationsOf(old)).toMatchObject([{ motion: 'static', style: 'real', aspect: '16:9' }])
    const dual = { ...old, variants: { landscape: 'wide.jpg', portrait: 'tall.jpg' } }
    expect(pick(dual, WIDE).url).toBe('wide.jpg')
    expect(pick(dual, TALL).url).toBe('tall.jpg')
    const live = { ...dual, tags: ['Pixel Art'], video: 'a.mp4', portraitVideo: 'b.mp4' }
    expect(pick(live, TALL)).toMatchObject({ motion: 'live', style: 'pixel', video: 'b.mp4' })
    expect(pick(live, TALL, { motion: 'static' }).url).toBe('tall.jpg')
  })

  it('fills what the second format leaves out and drops what cannot be shown', () => {
    const broken = { ...version('live', 'real', '16:9'), video: '' }
    const { items } = normalizeRegistry({
      version: '2',
      name: 'Nature',
      updatedAt: '',
      items: [
        { id: 'a', title: 'A', variations: [broken, version('static', 'real', '3:2')] },
        { id: 'b', title: 'B', variations: [broken] },
      ] as WallpaperItem[],
    })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      category: 'Nature',
      author: 'Unknown',
      url: 'static-real-3:2',
    })
    expect(items[0]?.variations).toHaveLength(1)
  })
})

describe('VariationPicker', () => {
  it('marks the shown version, disables what does not exist and moves where it must', async () => {
    const wrapper = mount(VariationPicker, { props: { item: lake, ratio: WIDE, modelValue: {} } })
    const chip = (name: string) => wrapper.findAll('button').find((b) => b.text() === name)!
    const pressed = () =>
      wrapper
        .findAll('button')
        .filter((b) => b.attributes('aria-pressed') === 'true')
        .map((b) => b.text())
    expect(pressed()).toEqual(['Live', 'Real', 'Auto · 16:9'])
    expect(chip('21:9').attributes('disabled')).toBeDefined()
    expect(chip('9:20').attributes('disabled')).toBeUndefined()
    expect(chip('9:20').attributes('title')).toBe('Also changes another setting')

    await chip('9:20').trigger('click')
    const chosen = wrapper.emitted('update:modelValue')![0]![0] as object
    await wrapper.setProps({ modelValue: chosen })
    expect(pressed()).toEqual(['Static', 'Real', '9:20'])
  })
})