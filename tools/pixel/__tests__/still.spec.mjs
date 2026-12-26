import { describe, expect, it } from 'vite-plus/test'
import { hasFfmpeg } from '../../outpaint/__tests__/helpers.mjs'
import { findJobs, whyNot } from '../convert.mjs'
import { DEFAULTS, chooseColors, drawArt, matchColors, prepare } from '../draw.mjs'
import { random } from '../random.mjs'
import { checkDrawn, checkArt } from '../verify.mjs'

/** A night sky with noise over a dark textured hill, with stars and a thin line. */
function night(width, height, tint = 0) {
  const next = random(3)
  const data = Buffer.alloc(width * height * 3)
  const set = (x, y, rgb) => data.set(rgb, (y * width + x) * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const t = y / height
      const leaf = (((x >> 1) * 7 + (y >> 1) * 13) % 5) * 9
      const noise = (next() - 0.5) * 5
      const rgb = t < 0.7 ? [20 + 60 * t, 30 + 40 * t, 90 + 60 * t] : [30, 40 + leaf, 34]
      set(
        x,
        y,
        rgb.map((v) => v + noise + tint),
      )
    }
  for (const [x, y] of [
    [40, 20],
    [100, 30],
  ])
    set(x, y, [250, 250, 255])
  for (let i = 0; i < 30; i++) set(120 + i, 20 + i, [240, 240, 250])
  return { width, height, data }
}

const make = (image, settings = DEFAULTS) => {
  const ready = prepare(image, image, settings)
  const palette = chooseColors([ready], settings)
  return { art: drawArt(ready, palette, settings), palette }
}

describe.skipIf(!hasFfmpeg)('drawing on the art grid', () => {
  const image = night(240, 160)
  const made = make(image)

  it('evens out noise but keeps stars, thin lines and fine texture', () => {
    const { art, palette } = made
    const at = (x, y) => palette.rgb[art.pixels[y * art.width + x]]
    expect(at(40, 20)[1]).toBeGreaterThan(200)
    for (let i = 2; i < 28; i += 3) expect(at(120 + i, 20 + i)[1]).toBeGreaterThan(200)
    const tones = (from, to) => new Set(art.pixels.subarray(from * 240, to * 240)).size
    expect(tones(130, 134)).toBeGreaterThan(4)
    let steps = 0
    for (let x = 1; x < 240; x++)
      if (art.pixels[60 * 240 + x] !== art.pixels[60 * 240 + x - 1]) steps++
    expect(steps).toBeLessThan(80)
  })

  it('gives the same result every time, within the asked colours', () => {
    expect(make(image).art.pixels).toEqual(made.art.pixels)
    expect(make(image, { ...DEFAULTS, colors: 24 }).palette.size).toBeLessThanOrEqual(24)
  })

  it('takes colours and light from the picture, not from the repainting', () => {
    const mean = ({ data }) => data.reduce((sum, v) => sum + v, 0) / data.length
    const matched = matchColors(night(240, 160, 40), image, image)
    expect(Math.abs(mean(matched) - mean(image))).toBeLessThan(4)
  })

  it('tells a drawn picture from a photo that was only sharpened', () => {
    const next = random(4)
    const lit = Array.from({ length: 240 * 160 }, () => next())
    // Leaves of one pixel in the photo; clumps of five by five in the drawing.
    const picture = (size) => {
      const data = Buffer.alloc(240 * 160 * 3)
      for (let y = 0; y < 160; y++)
        for (let x = 0; x < 240; x++) {
          const at = Math.floor(y / size) * size * 240 + Math.floor(x / size) * size
          data.fill(60 + Math.round(90 * lit[at]), (y * 240 + x) * 3, (y * 240 + x) * 3 + 3)
        }
      return { width: 240, height: 160, data }
    }
    const say = (image) => checkDrawn(image, picture(1)).problems.join()
    expect(say(picture(1))).toContain('still be a photo')
    expect(say(picture(5))).toBe('')
  })

  it('refuses art of another picture, in another shape or full of loose pixels', () => {
    const { art, palette } = made
    const say = (one, picture) => checkArt(one, palette, picture).problems.join()
    expect(say(art, image)).not.toMatch(/shape|look like/)
    expect(say(art, { ...image, data: Buffer.alloc(image.data.length, 255) })).toContain(
      'look like',
    )
    expect(say(art, night(240, 120))).toContain('shape')
    const next = random(1)
    const noisy = { ...art, pixels: art.pixels.map(() => Math.floor(next() * palette.size)) }
    expect(say(noisy, image)).toContain('loose')
  })

  it('lets art be plain only where its picture is plain', () => {
    const { palette } = made
    const flat = { ...made.art, pixels: made.art.pixels.map(() => made.art.pixels[0]) }
    const wall = { ...image, data: Buffer.alloc(image.data.length) }
    for (let i = 0; i < wall.data.length; i++) wall.data[i] = palette.rgb[flat.pixels[0]][i % 3]
    expect(checkArt(flat, palette, wall).problems).toEqual([])
    expect(checkArt(flat, palette, image).problems.join()).toContain('contrast')
  })
})

describe('choosing wallpapers', () => {
  const still = (aspect, more) => ({ motion: 'static', style: 'real', aspect, url: 'a', ...more })
  const own = still('3:2', { origin: 'original' })

  it('never takes the NSFW collection or scenes without a real picture', () => {
    expect(() => findJobs(['nsfw'])).toThrow('NSFW')
    expect(() => findJobs(['nsfw-local:x'])).toThrow('NSFW')
    expect(whyNot({ id: 'a', title: 'A', tags: ['Nude'], variations: [own] })).toBe('NSFW')
    const drawn = { id: 'a', title: 'A', variations: [still('16:9', { style: 'pixel' })] }
    expect(whyNot(drawn)).toContain('no real picture')
    expect(whyNot({ id: 'a', title: 'A', variations: [own] })).toBe(undefined)
  })
})