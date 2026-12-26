import { describe, expect, it } from 'vite-plus/test'
import { addGlow, gather, liftLines, shiftHues, snapEdges } from '../light.mjs'
import { random } from '../random.mjs'

const [W, H] = [96, 64]
const plane = (at) => Float32Array.from({ length: W * H }, (_, i) => at(i % W, Math.floor(i / W)))
const spread = (values) => {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length
  return Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length)
}

describe('detail in clumps', () => {
  it('takes contrast from single pixels and gives it to clumps', () => {
    const next = random(3)
    const noise = plane(() => 0.5 + 0.08 * (next() - 0.5))
    const clumps = plane((x, y) => 0.5 + 0.04 * Math.sign(Math.sin(x / 3) * Math.sin(y / 3)))
    expect(spread(gather(noise, W, H, 1))).toBeLessThan(spread(noise) * 0.7)
    expect(spread(gather(clumps, W, H, 1))).toBeGreaterThan(spread(clumps))
  })

  it('keeps a star', () => {
    const sky = plane((x, y) => (x === 40 && y === 30 ? 0.9 : 0.2))
    expect(gather(sky, W, H, 1)[30 * W + 40]).toBeGreaterThan(0.85)
  })
})

describe('the colour of light and shade', () => {
  const stripes = plane((x) => (x % 16 < 8 ? 0.35 : 0.55))

  it('makes shade cooler than light', () => {
    const [, , b] = shiftHues([stripes, plane(() => -0.04), plane(() => 0.04)], W, H, 1)
    expect(b[30 * W + 36]).toBeLessThan(0.04)
    expect(b[30 * W + 44]).toBeGreaterThan(0.04)
  })

  it('lifts shade off black and leaves light where it is', () => {
    const dark = plane((x) => (x < 48 ? 0.05 : 0.7))
    const [L] = shiftHues([dark, plane(() => 0), plane(() => 0)], W, H, 1)
    expect(L[30 * W + 5]).toBeGreaterThan(0.08)
    expect(L[30 * W + 90]).toBeCloseTo(0.7, 2)
  })

  it('leaves a grey picture grey', () => {
    const [, a, b] = shiftHues([stripes, plane(() => 0), plane(() => 0)], W, H, 1)
    expect(Math.max(...a.map(Math.abs), ...b.map(Math.abs))).toBe(0)
  })
})

describe('glow', () => {
  const lamp = (night) => plane((x, y) => (Math.hypot(x - 48, y - 32) < 3 ? 0.9 : night))
  const near = 32 * W + 56

  it('lights what is around a lamp at night, in its colour', () => {
    const L = lamp(0.15)
    const out = addGlow([L, plane(() => 0), L.map((v) => (v > 0.5 ? 0.12 : 0))], W, H, 1)
    expect(out[0][near]).toBeGreaterThan(0.17)
    expect(out[2][near]).toBeGreaterThan(0)
    expect(out[0][0]).toBeCloseTo(0.15)
  })

  it('only lights the lamps it is told about', () => {
    const L = lamp(0.15)
    const at = (box) => addGlow([L, plane(() => 0), plane(() => 0)], W, H, 1, [box])[0][near]
    expect(at([0.4, 0.4, 0.6, 0.6])).toBeGreaterThan(0.17)
    expect(at([0, 0, 0.2, 0.2])).toBeCloseTo(0.15)
  })

  it('does nothing by day', () => {
    const L = lamp(0.7)
    expect(addGlow([L, plane(() => 0), plane(() => 0)], W, H, 1)[0]).toEqual(L)
  })
})
describe('dark lines', () => {
  const flat = plane(() => 0)
  const photo = [plane((x) => (x < 40 ? 0.8 : 0.5)), flat, flat]
  const drawn = [photo[0].map((v, i) => (Math.abs((i % W) - 40) < 2 ? 0.1 : v)), flat, flat]

  it('go as light as the darkest thing the photo has there', () => {
    const [L] = liftLines(drawn, photo, W, H, 1)
    expect(L[30 * W + 40]).toBeGreaterThan(0.45)
    expect(L[30 * W + 10]).toBeCloseTo(0.8)
  })

  it('stay when the photo is that dark, or when not asked for', () => {
    expect(liftLines(drawn, drawn, W, H, 1)[0][30 * W + 40]).toBeLessThan(0.3)
    expect(liftLines(drawn, photo, W, H, 0)[0]).toBe(drawn[0])
  })
})

describe('clean edges', () => {
  it('gives a pixel that is half one colour and half another to one of them', () => {
    const edge = plane((x) => (x < 40 ? 0.2 : x === 40 ? 0.26 : 0.32))
    const [L] = snapEdges([edge, plane(() => 0), plane(() => 0)], W, H, 1)
    const middle = L[30 * W + 40]
    expect(Math.min(Math.abs(middle - 0.23), Math.abs(middle - 0.29))).toBeLessThan(0.01)
    expect(L[30 * W + 38]).toBeCloseTo(0.2)
    expect(L[30 * W + 42]).toBeCloseTo(0.32)
  })
})