import { describe, expect, it } from 'vite-plus/test'
import { FIND, suggest } from '../find.mjs'
import { Palette } from '../palette.mjs'
import { effectsFor } from '../pipeline.mjs'
import { random } from '../random.mjs'
import { checkRecipe } from '../recipe.mjs'
import { readArt } from '../still.mjs'
import { checkSameScene } from '../verify.mjs'

const [width, height] = [160, 100]

/** Night sky with stars over a busy green wood and a lake with flat streaks. */
function night() {
  const colors = [
    [16, 22, 52],
    [240, 240, 255],
    [40, 74, 30],
    [84, 128, 52],
    [22, 40, 18],
    [30, 44, 80],
    [54, 74, 120],
  ]
  const next = random(2)
  const pixels = new Uint8Array(width * height)
  const rows = Array.from({ length: height }, () => (next() > 0.5 ? 5 : 6))
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      pixels[y * width + x] =
        y < 45 ? 0 : y < 70 ? 2 + Math.floor(next() * 3) : next() > 0.96 ? 5 : rows[y]
  for (const [x, y] of [
    [20, 10],
    [70, 25],
    [130, 14],
    [45, 32],
    [100, 7],
    [150, 30],
  ])
    pixels[y * width + x] = 1
  return { width, height, pixels, palette: new Palette(colors) }
}

describe('what could move in a still', () => {
  const art = night()
  const share = (name, from, to) => {
    const part = FIND[name](art).subarray(from * width, to * width)
    return part.reduce((sum, on) => sum + on, 0) / part.length
  }

  it('finds the sky, its stars, leaves and water where they are', () => {
    expect(share('sky', 0, 40)).toBeGreaterThan(0.95)
    expect(share('sky', 50, 100)).toBeLessThan(0.02)
    const stars = FIND.stars(art)
    expect(stars[10 * width + 20] + stars[25 * width + 70] + stars[14 * width + 130]).toBe(3)
    expect(stars.reduce((sum, on) => sum + on, 0)).toBeLessThan(20)
    expect(share('leaves', 48, 67)).toBeGreaterThan(0.8)
    expect(share('water', 78, 95)).toBeGreaterThan(0.6)
    expect(share('water', 0, 40)).toBe(0)
  })

  it('writes a recipe that can be used, and none for a plain wall', () => {
    const { recipe } = suggest('a', 'nature', art)
    expect(recipe.effects.map((e) => e.type)).toEqual(['twinkle', 'shimmer', 'sway'])
    expect(() => checkRecipe(recipe)).not.toThrow()
    const wall = { ...art, pixels: new Uint8Array(width * height).fill(2) }
    // A plain area is no reason to move anything but a sky, which an outline then corrects.
    expect(suggest('a', 'nature', wall).recipe.effects.map((e) => e.type)).toEqual(['clouds'])
  })
})

describe('reading a still back', () => {
  const big = (rgb) => {
    const data = Buffer.alloc(8 * 4 * 3)
    for (let y = 0; y < 4; y++)
      for (let x = 0; x < 8; x++) data.set(rgb(x >> 1, y >> 1), (y * 8 + x) * 3)
    return { width: 8, height: 4, data }
  }

  it('gets every art pixel, and refuses what is not on the grid', () => {
    const colors = new Set()
    const image = big((x, y) => [x * 10, y * 10, 5])
    const { width: w, height: h, pixels } = readArt(image, colors)
    expect([w, h, colors.size]).toEqual([4, 2, 8])
    expect(pixels[5]).toBe((10 << 16) | (10 << 8) | 5)
    image.data[0] ^= 1
    expect(() => readArt(image, new Set())).toThrow('art grid')
  })
})

describe('one scene in every shape', () => {
  it('leaves out what moves beside a shape, and keeps the rest', () => {
    const [clouds, bush, rain] = [
      { type: 'clouds', layer: 'sky' },
      { type: 'sway', layer: 'bush' },
      { type: 'precipitation' },
    ]
    expect(effectsFor([clouds, bush, rain], { sky: [1] })).toEqual([clouds, rain])
  })

  it('notices a shape that shows something else', () => {
    const palette = new Palette([
      [20, 20, 20],
      [200, 200, 200],
    ])
    const half = (w, h, flip) => ({
      width: w,
      height: h,
      pixels: Uint8Array.from({ length: w * h }, (_, i) => Number(i % w < w / 2 === flip)),
    })
    const own = { width: 1920, height: 1080 }
    const wide = half(960, 540, true)
    expect(checkSameScene({ '16:9': wide, '4:3': half(800, 600, true) }, palette, own)).toEqual([])
    const other = checkSameScene({ '16:9': wide, '4:3': half(800, 600, false) }, palette, own)
    expect(other.join()).toContain('4:3 does not show')
  })
})