import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { decodeLoop, encodeLoop } from '../encode.mjs'
import { fillBehind, maskToGrid, polygonMask } from '../layers.mjs'
import { Palette, buildPalette } from '../palette.mjs'
import { saveItem, toItem } from '../pipeline.mjs'
import { flatten, removeSpecks, toGrid } from '../pixelize.mjs'
import { checkRecipe, listRecipes, loadRecipe } from '../recipe.mjs'
import { checkVideo } from '../verify.mjs'

const palette = new Palette([
  [10, 10, 10],
  [120, 60, 40],
  [122, 62, 42],
  [240, 220, 180],
])

describe('pixel art stages', () => {
  it('gives a cell the colour most of it has, never a mix', () => {
    const data = Buffer.from(
      Array.from({ length: 9 }, (_, i) => (i < 5 ? [240, 220, 180] : [10, 10, 10])).flat(),
    )
    expect([...toGrid({ width: 3, height: 3, data }, 3, palette).pixels]).toEqual([3])
  })

  it('builds a palette that keeps the asked colours', () => {
    const data = Buffer.from(Array.from({ length: 900 }, (_, i) => (i * 37) % 256))
    const made = buildPalette([{ data }], 12, 1, ['#ff0000'])
    expect(made.size).toBeLessThanOrEqual(12)
    expect(made.rgb).toContainEqual([255, 0, 0])
  })

  it('cleans flat areas without touching the rest', () => {
    const width = 8
    const pixels = new Uint8Array(64).fill(1)
    pixels[9] = 3
    pixels[20] = 2
    pixels[63] = 3
    const mask = new Uint8Array(64).fill(1)
    mask[63] = 0
    const out = flatten({ width, height: 8, pixels }, mask, palette).pixels
    expect([out[9], out[20], out[63]]).toEqual([1, 1, 3])
    // A speck that stands out strongly is detail.
    expect(removeSpecks({ width, height: 8, pixels }, palette).pixels[9]).toBe(3)
    expect(removeSpecks({ width, height: 8, pixels }, palette).pixels[20]).toBe(1)
  })

  it('cuts out areas and fills in what is behind them', () => {
    const half = polygonMask(
      [
        [0, 0],
        [0.5, 0],
        [0.5, 1],
        [0, 1],
      ],
      4,
      2,
    )
    expect([...half]).toEqual([1, 1, 0, 0, 1, 1, 0, 0])
    const pixels = Uint8Array.from([1, 1, 3, 0, 1, 1, 3, 0])
    expect([...fillBehind({ width: 4, height: 2, pixels }, half)]).toEqual([3, 3, 3, 0, 3, 3, 3, 0])
    const data = Buffer.alloc(4 * 2 * 3)
    data.fill(1, 0, 6)
    data.fill(1, 12, 18)
    expect([...maskToGrid({ width: 4, height: 2, data }, 2, 1)]).toEqual([1, 0])
  })

  it('saves a video that still shows the same pixels', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-pixel-'))
    try {
      const size = { width: 32, height: 20, fps: 12, count: 12 }
      const frame = (n) =>
        Uint8Array.from({ length: 640 }, (_, i) => [0, 1, 3][(((i % 32) >> 2) + n + (i >> 7)) % 3])
      const file = path.join(dir, 'loop.mp4')
      await encodeLoop(file, { ...size, palette, scale: 3, frame })
      expect(checkVideo(decodeLoop(file, size), frame, palette).problems).toEqual([])
      const other = (n) => frame(n + 1)
      expect(checkVideo(decodeLoop(file, size), other, palette).problems).toHaveLength(1)
      expect(fs.readdirSync(dir)).toEqual(['loop.mp4'])
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })

  it('refuses broken recipes and accepts every saved one', () => {
    for (const id of listRecipes()) expect(loadRecipe(id).id).toBe(id)
    const good = { id: 'a', title: 'A', category: 'B', shapes: { landscape: { prompt: 'x' } } }
    expect(checkRecipe(good)).toMatchObject({ fps: 12, seconds: 8, colors: 64 })
    const bad = (shape) => () => checkRecipe({ ...good, shapes: shape })
    expect(bad({})).toThrow(/needs "shapes"/)
    expect(bad({ square: { prompt: 'x' } })).toThrow(/unknown shape/)
    expect(bad({ landscape: { prompt: 'x', effects: [{ type: 'zoom' }] } })).toThrow(/zoom/)
    expect(bad({ landscape: { prompt: 'x', effects: [{ type: 'sway', layer: 'tree' }] } })).toThrow(
      /unknown layer/,
    )
  })

  it('saves a video per shape and keeps other items', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-pixel-'))
    try {
      const file = path.join(dir, 'pixel-local.json')
      const recipe = { id: 'a', title: 'A', category: 'B', shapes: { landscape: {}, portrait: {} } }
      const item = toItem(recipe, palette, dir)
      expect(item.video).toBe(path.join(dir, 'a-loop.mp4'))
      expect(item.portraitVideo).toBe(path.join(dir, 'a-portrait-loop.mp4'))
      saveItem(file, { version: '1.0.0', name: 'Pixel Art' }, { id: 'other' })
      saveItem(file, {}, item)
      saveItem(file, {}, item)
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      expect(saved.name).toBe('Pixel Art')
      expect(saved.items.map((i) => i.id)).toEqual(['other', 'a'])
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  })
})