import { describe, expect, it } from 'vite-plus/test'
import {
  hasDualVariants,
  inferOrientation,
  isLocalFilePath,
  resolveVariantUrl,
  stripQuotes,
} from '@/services/native'
import type { WallpaperItem } from '@/types/app'

const baseItem: WallpaperItem = {
  id: 'alpine-valley',
  title: 'Alpine Valley',
  author: 'Test',
  resolution: '4K',
  category: 'Landscape',
  url: 'https://example.com/default.jpg',
}

describe('native helpers', () => {
  it('strips surrounding quotes from pasted local paths', () => {
    expect(stripQuotes('  "C:\\Walls\\reg.json"  ')).toBe('C:\\Walls\\reg.json')
    expect(stripQuotes("'/storage/emulated/0/reg.json'")).toBe('/storage/emulated/0/reg.json')
  })

  it('distinguishes local file paths from remote URLs and bundled /store/ paths', () => {
    expect(isLocalFilePath('D:\\walls\\reg.json')).toBe(true)
    expect(isLocalFilePath('/storage/emulated/0/Download/reg.json')).toBe(true)
    expect(isLocalFilePath('file:///C:/walls/reg.json')).toBe(true)
    expect(isLocalFilePath('/store/curated.json')).toBe(false)
    expect(isLocalFilePath('https://example.com/reg.json')).toBe(false)
  })

  it('resolves orientation variants and dual-variant badges', () => {
    const dual: WallpaperItem = {
      ...baseItem,
      variants: {
        landscape: 'https://example.com/land.jpg',
        portrait: 'https://example.com/port.jpg',
      },
    }
    expect(hasDualVariants(dual)).toBe(true)
    expect(inferOrientation(dual)).toBe('universal')
    expect(resolveVariantUrl(dual, true)).toBe('https://example.com/land.jpg')
    expect(resolveVariantUrl(dual, false)).toBe('https://example.com/port.jpg')

    expect(hasDualVariants(baseItem)).toBe(false)
    expect(inferOrientation({ ...baseItem, dimensions: '3840×2160' })).toBe('landscape')
    expect(inferOrientation({ ...baseItem, dimensions: '1080×2400' })).toBe('portrait')
  })
})
