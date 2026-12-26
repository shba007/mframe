import { describe, expect, it } from 'vite-plus/test'
import { animate } from '../animate.mjs'
import { EFFECTS, OVERLAYS, SETTINGS as KNOWN } from '../effects/index.mjs'
import { buildPalette } from '../palette.mjs'
import { checkLoop } from '../verify.mjs'

const [width, height, count] = [80, 50, 24]

/** Sky over a hill with a tree; the tree's area is the moving layer. */
function scene(effects) {
  const data = Buffer.alloc(width * height * 3)
  const [tree, ground, sky] = [0, 1, 2].map(() => new Uint8Array(width * height))
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * width + x
      const inTree = Math.hypot(x - 30, y - 22) < 14
      const leaf = (x * 7 + y * 13) % 5
      const rgb = inTree
        ? [30 + leaf * 14, 50 + leaf * 16, 30 + leaf * 6]
        : y > 34
          ? [70, 60 + leaf * 4, 40]
          : [220, 150 + ((x >> 3) % 4) * 14, 110]
      data.set(rgb, at * 3)
      ;(inTree ? tree : y > 34 ? ground : sky)[at] = 1
    }
  const palette = buildPalette([{ data }], 20, 3)
  const pixels = new Uint8Array(width * height)
  for (let i = 0; i < pixels.length; i++)
    pixels[i] = palette.nearest(...data.subarray(i * 3, i * 3 + 3))
  return { width, height, pixels, palette, layers: { tree, ground, sky }, effects, seed: 5 }
}

const SETTINGS = {
  sway: { layer: 'tree', amount: 2, clump: [6, 5] },
  lean: { layer: 'tree', trees: [[0.375, 0.72, 0.16, 0.17]] },
  canopy: { layer: 'tree', size: 5, colors: ['#1e321e', '#3a5a2e', '#667247', '#a08c5a'] },
  litter: { layer: 'ground', still: 10, moving: 6, travel: [8, 30], colors: ['#dca06e'] },
  clouds: { layer: 'sky', behind: ['tree'], drift: 10 },
  particles: { from: 'tree', travel: [60, 30], count: 30, loops: 2, colors: ['#a5642f'] },
  smoke: { at: [0.6, 0.6], color: '#ffffff', rise: 25, drift: 10 },
  flicker: { layer: 'tree', calm: 0.2, step: 0.08 },
  shimmer: { layer: 'tree', glints: 0.3 },
  pour: { layer: 'tree', streak: [2, 6], travel: [0, 60], step: 0.06 },
  precipitation: { kind: 'snow', count: 40 },
  glow: { layer: 'sky', patch: [14, 8], travel: [12, 3], step: 0.06, share: 0.8 },
  swell: { layer: 'ground', amount: [4, 2], length: 20 },
  ripples: { layer: 'ground', count: 12, size: 10 },
  twinkle: { layer: 'tree', share: 1 },
  meteor: { layer: 'tree', from: [0.2, 0.2], at: [0.6, 0.6] },
}

describe('pixel art effects', () => {
  it('has a test for every effect, with settings a recipe may use', () => {
    for (const [type, { layer: _, ...settings }] of Object.entries(SETTINGS))
      for (const name of Object.keys(settings)) expect(KNOWN[type].split(' ')).toContain(name)
    expect(Object.keys(SETTINGS).toSorted()).toEqual(Object.keys(EFFECTS).toSorted())
  })

  for (const [type, settings] of Object.entries(SETTINGS))
    it(`${type} moves, repeats exactly and stays in the palette`, () => {
      const piece = scene([{ type, ...settings }])
      const frame = animate(piece)
      const first = frame(0, count)
      expect(frame(count, count)).toEqual(first)
      expect(animate(piece)(5, count)).toEqual(frame(5, count))
      let changed = 0
      let outside = 0
      for (let n = 0; n < count; n++)
        frame(n, count).forEach((c, i) => {
          if (c >= piece.palette.size) outside++
          if (c !== first[i]) changed++
        })
      expect(outside).toBe(0)
      expect(changed).toBeGreaterThan(20)
    })

  // Leaves, rain and smoke are in the air at every moment; the scene below them is not.
  const onStills = Object.entries(SETTINGS).filter(
    ([type]) => !OVERLAYS.has(type) && type !== 'litter',
  )
  for (const [type, settings] of onStills)
    it(`${type} begins exactly on a still`, () => {
      // A crown that is drawn anew is not the one in the still.
      const { colors: _, ...own } = settings
      const piece = { ...scene([{ type, ...own }]), rest: true }
      const frame = animate(piece)
      expect(frame(0, count)).toEqual(piece.pixels)
      const later = Array.from({ length: count }, (_, n) => frame(n, count))
      expect(later.some((f) => f.some((c, i) => c !== piece.pixels[i]))).toBe(true)
    })

  it('water that always falls is as strong at the start as later', () => {
    const piece = { ...scene([{ type: 'pour', ...SETTINGS.pour, always: true }]), rest: true }
    const frame = animate(piece)
    const streaks = (n) => frame(n, count).filter((c, i) => c !== piece.pixels[i]).length
    expect(streaks(0)).toBeGreaterThan(streaks(count >> 1) * 0.6)
  })

  it('sway leaves everything away from its layer untouched', () => {
    const piece = scene([{ type: 'sway', ...SETTINGS.sway }])
    const frame = animate(piece)
    const moved = []
    for (let n = 0; n < count; n++)
      frame(n, count).forEach((c, i) => {
        const [x, y] = [i % width, Math.floor(i / width)]
        if (Math.hypot(x - 30, y - 22) > 21 && c !== piece.pixels[i]) moved.push([x, y])
      })
    expect(moved).toEqual([])
  })

  it('a tree leans from its tip and stands on its foot', () => {
    const piece = scene([{ type: 'lean', ...SETTINGS.lean }])
    const frame = animate(piece)
    const moved = new Uint32Array(height)
    for (let n = 0; n < count; n++)
      frame(n, count).forEach((c, i) => (moved[Math.floor(i / width)] += c !== piece.pixels[i]))
    expect(moved[14]).toBeGreaterThan(0)
    expect([...moved.subarray(34)].every((v) => v === 0)).toBe(true)
  })

  it('the canopy moves in separate clusters and shows every tone', () => {
    const piece = scene([{ type: 'canopy', ...SETTINGS.canopy }])
    const frame = animate(piece)
    const tones = SETTINGS.canopy.colors.map((hex) =>
      piece.palette.nearest(...[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))),
    )
    const seen = new Set(frame(0, count).filter((_, i) => piece.layers.tree[i]))
    for (const tone of tones) expect(seen).toContain(tone)
    // One gust passes through: the crown's sides do not change at the same moments.
    const changes = [0, 1].map((side) =>
      Array.from({ length: count }, (_, n) => {
        const [a, b] = [frame(n, count), frame(n + 1, count)]
        return a.filter((c, i) => c !== b[i] && Number(i % width > 30) === side).length
      }),
    )
    expect(changes[0]).not.toEqual(changes[1])
  })

  it('a crown cut from the painting keeps its colours and leaves no holes', () => {
    const piece = scene([{ type: 'canopy', layer: 'tree', size: 5 }])
    const frame = animate(piece)
    const [first, later] = [frame(0, count), frame(7, count)]
    expect(later).not.toEqual(first)
    const sky = new Set(piece.pixels.filter((_, i) => piece.layers.sky[i]))
    const holes = later.filter(
      (c, i) => Math.hypot((i % width) - 30, Math.floor(i / width) - 22) < 9 && sky.has(c),
    )
    expect(holes).toHaveLength(0)
  })

  it('clouds only use the colours of the sky, also behind the tree', () => {
    const piece = scene([
      { type: 'clouds', ...SETTINGS.clouds },
      { type: 'canopy', ...SETTINGS.canopy },
    ])
    const { sky, tree } = piece.layers
    const own = new Set(piece.pixels.filter((_, i) => sky[i]))
    const leaves = new Set(
      SETTINGS.canopy.colors.map((hex) =>
        piece.palette.nearest(...[1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16))),
      ),
    )
    const frame = animate(piece)
    for (let n = 0; n < count; n += 5) {
      const wrong = frame(n, count).filter(
        (c, i) => i < 30 * width && (sky[i] || tree[i]) && !own.has(c) && !leaves.has(c),
      )
      expect(wrong).toHaveLength(0)
    }
  })

  it('fallen leaves stay on their ground', () => {
    const piece = scene([{ type: 'litter', ...SETTINGS.litter }])
    const frame = animate(piece)
    for (let n = 0; n < count; n++)
      expect(
        frame(n, count).filter((c, i) => !piece.layers.ground[i] && c !== piece.pixels[i]),
      ).toHaveLength(0)
  })

  it('the check finds a jump, a stray pixel and a part that stands still', () => {
    const piece = scene([{ type: 'sway', ...SETTINGS.sway }])
    const frame = animate(piece)
    const good = (n) => frame(n, count)
    expect(checkLoop(piece, good, good, count).problems).toEqual([])
    const jump = (n) => (n === count ? frame(3, count) : good(n))
    expect(checkLoop(piece, jump, good, count).problems.join()).toMatch(/does not close/)
    const stray = (n) => {
      const out = good(n).slice()
      if (n === 4) out[out.length - 1] ^= 1
      return out
    }
    expect(checkLoop(piece, good, stray, count).problems.join()).toMatch(/outside the moving/)
    const still = () => piece.pixels
    expect(checkLoop(piece, still, still, count).problems.join()).toMatch(/hardly moves/)
  })
})