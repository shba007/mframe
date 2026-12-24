import { beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { createPinia, setActivePinia } from 'pinia'
import * as native from '@/services/native'
import { useWallpaperStore } from '@/stores/wallpaper'
import { iconMaskUrl } from '@/utils/collectionIcon'
import type { WallpaperItem, WallpaperRegistry } from '@/types/app'

const item = (id: string): WallpaperItem => ({
  id,
  title: id,
  author: 'a',
  resolution: '4K',
  category: 'c',
  url: `https://example.com/${id}.jpg`,
})

const registry = (name: string, ids: string[], icon?: string): WallpaperRegistry => ({
  version: '1',
  name,
  updatedAt: '',
  icon,
  items: ids.map(item),
})

describe('collections', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('counts each registry once and filters to the chosen one', async () => {
    vi.spyOn(native, 'fetchRegistry').mockImplementation(async (url) =>
      url === 'one' ? registry('One', ['a', 'b'], '<svg/>') : registry('Two', ['b', 'c']),
    )
    const store = useWallpaperStore()
    await store.loadRegistries(['one', 'two'])

    expect(store.collections.map((c) => [c.name, c.count, c.icon])).toEqual([
      ['One', 2, '<svg/>'],
      ['Two', 1, undefined],
    ])
    store.collectionFilter = 'two'
    expect(store.filteredItems.map((i) => i.id)).toEqual(['c'])

    // A collection that is removed falls back to everything.
    await store.loadRegistries(['one'])
    expect(store.activeCollection).toBeNull()
    expect(store.filteredItems).toHaveLength(2)
  })

  it('only turns SVG markup into an icon, as an image URL', () => {
    const fallback = iconMaskUrl(null)
    expect(iconMaskUrl('<img src=x onerror=alert(1)>')).toBe(fallback)
    const url = iconMaskUrl('<svg viewBox="0 0 2 2"><circle r="1"/></svg>')
    expect(url.startsWith('url("data:image/svg+xml,')).toBe(true)
    expect(decodeURIComponent(url)).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(url.slice(5, -2)).not.toContain('"')
  })
})