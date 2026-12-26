import { describe, expect, it } from 'vite-plus/test'
import { brightSpots, echo, leaningTree, measureLean, nightSky } from '../beyond.mjs'
import { mend, patchMask } from '../mend.mjs'
import { Palette } from '../palette.mjs'
import { random } from '../random.mjs'
import { makeSeamless } from '../seamless.mjs'

const dot = (picture, i, v) => picture.fill(v, i * 3, i * 3 + 3)

describe('taking a page out of a recording', () => {
  const [W, H] = [40, 30]
  const picture = (k) => Buffer.from({ length: W * H * 3 }, (_, i) => (i * 7 + k * 31) % 251)
  const clip = { width: W, height: H, usual: picture(0), frames: [picture(1), picture(2)] }

  it('puts moving art from next to it over a button, and leaves the rest alone', () => {
    const patch = { circle: [30, 20, 4], by: [0, -10] }
    const mask = patchMask(patch, W, H)
    const { frames } = mend(clip, [patch])
    frames.forEach((frame, k) =>
      mask.forEach((on, i) => {
        const from = (on ? i - 10 * W : i) * 3
        expect(frame[i * 3]).toBe(clip.frames[k][from])
      }),
    )
  })

  it('only covers the outside of a rounded corner', () => {
    const mask = patchMask({ corner: 'bottom right', radius: 10 }, W, H)
    expect(mask[W * H - 1]).toBe(1)
    expect(mask[(H - 9) * W + W - 9]).toBe(0)
    expect(mask[0]).toBe(0)
  })

  it('makes a patch as light as what is around it', () => {
    const slope = Buffer.alloc(W * H * 3)
    for (let i = 0; i < W * H; i++) dot(slope, i, 40 + 4 * Math.floor(i / W))
    const patch = { box: [10, 4, 16, 8], by: [0, 16], match: true }
    const { usual } = mend({ ...clip, usual: slope }, [patch])
    expect(Math.abs(usual[(6 * W + 12) * 3] - slope[(6 * W + 12) * 3])).toBeLessThan(5)
  })

  it('gives shaded art its light back', () => {
    const grey = Buffer.alloc(W * H * 3, 100)
    const { usual } = mend({ ...clip, usual: grey }, [{ box: [0, 0, W, 2], light: 1.2 }])
    expect([usual[0], usual[W * 6]]).toEqual([120, 100])
  })

  it('refuses a patch that would copy itself', () => {
    expect(() => mend(clip, [{ box: [0, 0, 9, 9], by: [3, 0] }])).toThrow('from itself')
    expect(() => mend(clip, [{ box: [0, 0, 9, 9], by: [-3, 0] }])).toThrow('outside')
  })
})

describe('a loop from a recording that is too short', () => {
  const [W, H, N, COUNT] = [24, 16, 40, 28]
  const next = random(3)
  const speed = Array.from({ length: W * H }, () => 9 + Math.floor(next() * 6))
  const frames = Array.from({ length: N }, (_, k) => {
    const frame = Buffer.alloc(W * H * 3)
    speed.forEach((s, i) => dot(frame, i, Math.round(128 + 90 * Math.sin((6.283 * k) / s + i))))
    return frame
  })
  const loop = makeSeamless(frames, W, H, COUNT).frames
  const step = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length

  it('starts over with no larger step than the others', () => {
    const steps = loop.map((frame, k) => step(loop.at(k - 1), frame))
    expect(loop).toHaveLength(COUNT)
    expect(steps[0]).toBeLessThan(Math.max(...steps.slice(1)) * 1.05)
    expect(steps[0]).toBeLessThan(step(frames[COUNT - 1], frames[0]))
  })

  it('blends soft shadows but never fades a glint', () => {
    const [w, h] = [60, 40]
    const lit = random(5)
    const glints = Array.from({ length: 40 }, () => [Math.floor(lit() * w * h), lit() * N])
    const water = Array.from({ length: N }, (_, k) => {
      const frame = Buffer.alloc(w * h * 3)
      for (let i = 0; i < w * h; i++)
        dot(frame, i, Math.round(90 + 20 * Math.sin((i % w) / 9 + k / 4)))
      for (const [i, at] of glints) if (Math.abs(k - at) < 5) dot(frame, i, 230)
      return frame
    })
    for (const frame of makeSeamless(water, w, h, COUNT).frames)
      for (let i = 0; i < w * h; i++) {
        const v = frame[i * 3]
        expect(v < 118 || v > 205).toBe(true)
      }
  })
})

describe('what moves around a clip', () => {
  const [w, h] = [40, 48]
  const lean = [0, 3, -2]
  const tree = (dx) => {
    const picture = Buffer.alloc(w * h * 3, 200)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (Math.abs(x - 20 - dx) < 3 + (y % 5)) dot(picture, y * w + x, 9)
    return picture
  }
  const frames = lean.map(tree)
  const clip = { width: w, height: h, frames, usual: frames[0], median: frames[0] }
  const palette = new Palette([
    [200, 200, 200],
    [9, 9, 9],
    [255, 255, 255],
  ])

  it('measures how far a tree leans', () => {
    measureLean(clip, [5, 0, 35, h]).forEach((row, k) => expect(row(20)).toBe(lean[k]))
  })

  it('makes a tree next to the clip lean along, and fills in what was behind it', () => {
    const shape = { grid: [100, h], at: [0, 0] }
    const pixels = new Uint8Array(100 * h)
    for (let y = 0; y < h; y++) pixels.fill(1, y * 100 + 68, y * 100 + 73)
    const outline = [
      [60, 0],
      [80, 0],
      [80, h],
      [60, h],
    ]
    const { draw } = leaningTree(clip, shape, { pixels, palette }, { outline, like: [5, 0, 35, h] })
    const out = pixels.slice()
    draw(out, 1)
    expect([...out.subarray(20 * 100 + 66, 20 * 100 + 78)]).toEqual([
      0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0,
    ])
  })

  it('lays the glitter of the clip over added water and nothing over the clip', () => {
    const wet = Array.from({ length: 2 }, () => Buffer.alloc(w * h * 3, 80))
    dot(wet[1], 20 * w + 35, 180)
    const water = { width: w, height: h, frames: wet, usual: wet[0], median: wet[0] }
    const shape = { grid: [80, h], at: [0, 0] }
    const outline = [
      [0, 0],
      [80, 0],
      [80, h],
      [0, h],
    ]
    const draw = echo(
      water,
      shape,
      { pixels: new Uint8Array(80 * h), palette: new Palette([[80, 80, 80]]) },
      {
        outline,
        steps: [
          [-20, -2],
          [0, 10],
        ],
      },
    )
    const out = Buffer.alloc(80 * h * 3, 50)
    draw(out, 1)
    expect(out[(22 * 80 + 55) * 3]).toBe(150)
    expect(out.filter((v) => v !== 50)).toHaveLength(3 * 2)
  })

  it('leads the night sky over from the clip without a line, and keeps painted stars', () => {
    const [cw, ch, top] = [48, 40, 60]
    const weave = (x, y) => ((x + y) % 2 ? 4 : -4)
    const median = Buffer.alloc(cw * ch * 3)
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) dot(median, y * cw + x, 60 + weave(x, y))
    const sky = new Palette([
      [30, 30, 30],
      [230, 230, 230],
    ])
    const pixels = new Uint8Array(cw * (ch + top))
    pixels[10 * cw + 20] = 1
    const outline = [
      [0, 0],
      [cw, 0],
      [cw, top],
      [0, top],
    ]
    const { rgb } = nightSky(
      { width: cw, height: ch, median },
      { grid: [cw, ch + top], at: [0, top] },
      { pixels, palette: sky },
      { outline, weave: [8, 8, 40, 32], lead: 40 },
    )
    const row = (y) =>
      Array.from({ length: cw }, (_, x) => rgb[(y * cw + x) * 3]).reduce((a, b) => a + b) / cw
    expect(Math.abs(row(top - 1) - 60)).toBeLessThan(4)
    expect(row(4)).toBeLessThan(35)
    expect(rgb[(10 * cw + 20) * 3]).toBeGreaterThan(200)
    expect(rgb[((top - 1) * cw + 21) * 3]).not.toBe(rgb[((top - 1) * cw + 22) * 3])
  })

  it('finds stars', () => {
    const pixels = new Uint8Array(20 * 20)
    pixels[5 * 20 + 5] = 2
    const mask = brightSpots(new Uint8Array(400).fill(1), {
      width: 20,
      height: 20,
      pixels,
      palette,
    })
    expect(mask.indexOf(1)).toBe(105)
    expect(mask.reduce((a, b) => a + b)).toBe(1)
  })
})