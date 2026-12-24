import { describe, expect, it } from 'vite-plus/test'
import { Palette } from '../palette.mjs'
import { blendSky, growSky } from '../sky.mjs'

const W = 120
const H = 40
const palette = new Palette([
  [200, 200, 220],
  [206, 206, 220],
  [212, 212, 220],
  [218, 218, 220],
  [224, 224, 220],
  [90, 60, 40],
])
const colors = [0, 1, 2, 3, 4]
const art = (color) => ({
  width: W,
  height: H,
  pixels: Uint16Array.from({ length: W * H }, (_, i) => color(i % W, Math.floor(i / W))),
})
const all = new Uint8Array(W * H).fill(1)
const none = new Uint8Array(W * H)

describe('added sky', () => {
  it('meets the colour of the clip and keeps its own further away', () => {
    const joins = [{ x: 0, side: 1, colors: Array(H).fill([224, 224, 220]) }]
    const flat = art(() => 0)
    const out = blendSky(flat, { sky: all, hole: none, joins, palette, colors, reach: 80 })
    const mean = (x) => {
      let sum = 0
      for (let y = 0; y < H; y++) sum += out[y * W + x]
      return sum / H
    }
    expect(mean(0)).toBe(4)
    expect(mean(40)).toBeLessThan(mean(4))
    expect(mean(100)).toBe(0)
  })

  it('fills a hole with tones between those around it, without a straight edge', () => {
    const hole = Uint8Array.from(all, (_, i) => (i % W > 40 && i % W < 80 ? 1 : 0))
    const sides = art((x) => (x <= 40 ? 0 : x >= 80 ? 4 : 5))
    const out = blendSky(sides, { sky: all, hole, joins: [], palette, colors })
    const middle = Array.from({ length: H }, (_, y) => out[y * W + 60])
    for (const c of middle) expect([1, 2, 3]).toContain(c)
    const edges = Array.from({ length: H }, (_, y) => {
      const row = out.slice(y * W, (y + 1) * W)
      return row.findIndex((c) => c >= 2)
    })
    expect(new Set(edges).size).toBeGreaterThan(3)
  })

  it('leaves everything that is not sky alone', () => {
    const roof = art((x, y) => (y > 25 ? 5 : 0))
    const sky = Uint8Array.from(roof.pixels, (c) => (c === 5 ? 0 : 1))
    const joins = [{ x: 0, side: 1, colors: Array(H).fill([224, 224, 220]) }]
    const out = blendSky(roof, { sky, hole: none, joins, palette, colors })
    expect(out.every((c, i) => sky[i] || c === 5)).toBe(true)
  })

  it('grows down to the roofs but not through them', () => {
    const start = Uint8Array.from(all, (_, i) => (i < W * 5 ? 1 : 0))
    const alike = Uint8Array.from(all, (_, i) => (Math.floor(i / W) === 20 ? 0 : 1))
    const out = growSky(start, alike, W, H, 45)
    expect(out[19 * W + 10]).toBe(1)
    expect(out[20 * W + 10]).toBe(0)
    expect(out[21 * W + 10]).toBe(0)
  })
})