/** What moves around a restored clip, in step with the clip itself. */
import { fillBehind, grow, polygonMask } from './layers.mjs'
import { smoothOver, softChange } from './smooth.mjs'

const light = (rgb, p) => rgb[p] + rgb[p + 1] + rgb[p + 2]

export const outlineMask = (outline, W, H) =>
  polygonMask(
    outline.map(([x, y]) => [x / W, y / H]),
    W,
    H,
  )

/**
 * How far a tree leans in every picture, for every row: the wind bends its top the most.
 * `box` is where the tree is in the clip.
 */
export function measureLean({ width: w, frames, usual }, [left, top, right, bottom], reach = 10) {
  const band = 12
  const rows = Math.ceil((bottom - top) / band)
  return frames.map((frame) => {
    const found = Array.from({ length: rows }, (_, n) => {
      let best = { error: Infinity, dx: 0 }
      for (let dx = -reach; dx <= reach; dx++) {
        let [error, count] = [0, 0]
        for (let y = top + n * band; y < Math.min(bottom, top + (n + 1) * band); y++)
          for (let x = Math.max(left, left - dx); x < Math.min(right, right - dx); x++) {
            error += Math.abs(light(frame, (y * w + x + dx) * 3) - light(usual, (y * w + x) * 3))
            count++
          }
        error = error / count + Math.abs(dx) * 0.05
        if (error < best.error) best = { error, dx }
      }
      return best.dx
    })
    // One band alone can be mistaken; its neighbours settle it.
    const calm = found.map(
      (_, n) => found.slice(Math.max(0, n - 1), n + 2).toSorted((a, b) => a - b)[Math.min(1, n)],
    )
    return (y) => {
      const at = Math.max(0, Math.min(rows - 1, (y - top) / band - 0.5))
      const n = Math.floor(at)
      return Math.round(calm[n] + ((calm[n + 1] ?? calm[n]) - calm[n]) * (at - n))
    }
  })
}

/**
 * Trees that lean like one in the clip.
 * @param settings outline: around the tree, like: its box in the clip, dark: how light it can be,
 *   early: pictures it is ahead, share: how much of the lean it takes over
 */
export function leaningTree(clip, shape, { pixels, palette }, settings) {
  const [W, H] = shape.grid
  const { dark = 110, early = 0, share = 1 } = settings
  const count = clip.frames.length
  const lean = measureLean(clip, settings.like)
  const area = outlineMask(settings.outline, W, H)
  const lum = palette.rgb.map(([r, g, b]) => r + g + b)
  const tree = area.map((on, i) => (on && lum[pixels[i]] < dark ? 1 : 0))
  const behind = fillBehind({ width: W, height: H, pixels }, tree)
  const cells = []
  grow(area, W, H, 10).forEach((on, i) => on && cells.push(i))
  const draw = (index, k) => {
    const row = lean[(((k + early) % count) + count) % count]
    for (const i of cells) {
      const x = i % W
      const y = Math.floor(i / W)
      const from = x - Math.round(row(y - shape.at[1]) * share)
      if (from >= 0 && from < W && tree[y * W + from]) index[i] = pixels[y * W + from]
      else if (tree[i]) index[i] = behind[i]
    }
  }
  return { draw, tree, behind }
}

/**
 * Water that goes on past the clip. The painting lies still; the clip's own glitter, foam and
 * shadows are laid over it, taken from further along the same wave so that waves run on.
 * @param settings outline: the water; steps: [x, y] to go until a place is inside the clip, one
 *   along a wave for the sides and one from wave to wave for above and below; strength;
 *   avoid: { box, by } for what may be seen only once, such as a ring where a drop fell
 */
export function echo(clip, shape, { pixels, palette }, settings) {
  const [W, H] = shape.grid
  const [ax, ay] = shape.at
  const { width: w, height: h } = clip
  const { strength = 1, fade = 6, steps, avoid } = settings
  const inside = (v, n) => v >= 0 && v < n
  const locate = (i) => {
    let [x, y] = [(i % W) - ax, Math.floor(i / W) - ay]
    for (let n = 0; !inside(x, w) && n < 40; n++) {
      x += steps[0][0]
      y += steps[0][1]
    }
    for (let n = 0; !inside(y, h) && n < 40; n++) {
      x += steps[1][0]
      y += steps[1][1]
    }
    if (avoid) {
      const [left, top, right, bottom] = avoid.box
      if (x >= left && x < right && y >= top && y < bottom) {
        x += avoid.by[0]
        y += avoid.by[1]
      }
    }
    if (!inside(x, w) || !inside(y, h)) throw new Error('the steps of an echo never reach the clip')
    return y * w + x
  }
  // It fades out at the shore, but not where the clip begins.
  let ring = outlineMask(settings.outline, W, H)
  const depth = new Float32Array(W * H)
  for (let n = 0; n < fade; n++) {
    ring.forEach((on, i) => on && (depth[i] += 1 / fade))
    ring = grow(ring, W, H, -1)
  }
  const cells = []
  depth.forEach((much, i) => {
    const [x, y] = [(i % W) - ax, Math.floor(i / W) - ay]
    if (!much || (inside(x, w) && inside(y, h))) return
    // Shadows are long and soft, so any seam in them would show: they follow the wave exactly.
    const ex = Math.max(0, Math.min(w - 1, x))
    let ey = y + ((x - ex) * steps[0][1]) / Math.abs(steps[0][0])
    let share = 1
    if (ey < 0) {
      const wave = steps[1][1]
      ey += wave * Math.ceil(-ey / wave)
      share = Math.min(1, (wave - ey) / (wave / 4))
    }
    ey = Math.max(0, Math.min(h - 1, Math.round(ey)))
    const from = locate(i) * 3
    // Foam does not belong on deep water: glitter only goes where the water looks alike.
    const other = [0, 1, 2].map((c) => palette.rgb[pixels[i]][c] - clip.median[from + c])
    const alike = Math.exp(-((Math.hypot(...other) / 55) ** 2))
    const place = [i * 3, from, (ey * w + ex) * 3, ex * 3]
    cells.push([...place, share, much, much * strength * alike])
  })
  const soft = clip.frames.map((frame) => softChange(frame, clip.median, w, h))
  // The painting was made around `usual`, so it has the shadows of that moment already.
  const painted = softChange(clip.usual, clip.median, w, h)
  return (out, k) => {
    const frame = clip.frames[k]
    const low = soft[k]
    for (const [to, from, wave, first, share, much, shine] of cells)
      for (let c = 0; c < 3; c++) {
        const glitter = frame[from + c] - clip.median[from + c] - low[from + c]
        const near = low[first + c] - painted[first + c]
        const shadow = (low[wave + c] - painted[wave + c]) * share + near * (1 - share)
        const v = out[to + c] + shadow * much + glitter * shine
        out[to + c] = Math.max(0, Math.min(255, Math.round(v)))
      }
  }
}

/** Small things brighter than what is around them, such as stars. */
export function brightSpots(mask, { width: w, height: h, pixels, palette }, by = 60) {
  const lum = palette.rgb.map(([r, g, b]) => r + g + b)
  return mask.map((on, i) => {
    if (!on) return 0
    const [x, y] = [i % w, Math.floor(i / w)]
    const near = []
    for (const [dx, dy] of [
      [-4, 0],
      [4, 0],
      [0, -4],
      [0, 4],
      [-3, -3],
      [3, 3],
      [-3, 3],
      [3, -3],
    ])
      if (x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h)
        near.push(lum[pixels[i + dy * w + dx]])
    return lum[pixels[i]] > near.toSorted((a, b) => a - b)[near.length >> 1] + by ? 1 : 0
  })
}
/**
 * A moon near the top of the clip glows on past it: as strong, at every distance, as along the
 * clip's first row. The painting has a glow of its own, which this replaces.
 */
function moonlight(soft, { width: w, base }, { grid: [W], at: [ax, ay] }, { at, reach }) {
  const [mx, my] = at
  const glow = (away, c) => {
    const x = mx + Math.sqrt(Math.max(0, away * away - my * my))
    if (x >= Math.min(w - 1, mx + reach)) return 0
    const p = Math.floor(x)
    const here = base[p * 3 + c] + (base[p * 3 + 3 + c] - base[p * 3 + c]) * (x - p)
    return Math.max(0, here - base[Math.min(w - 1, mx + reach) * 3 + c])
  }
  for (let y = 0; y < ay; y++) {
    const plain = (y * W + ax + Math.min(w - 1, mx + reach)) * 3
    const dark = [0, 1, 2].map((c) => soft[plain + c])
    for (let x = 0; x < W; x++) {
      const side = Math.abs(x - ax - mx)
      if (side >= reach) continue
      const share = Math.min(1, (3 * (reach - side)) / reach)
      const away = Math.hypot(side, y - ay - my)
      for (let c = 0; c < 3; c++) {
        const i = (y * W + x) * 3 + c
        soft[i] += (dark[c] + glow(away, c) - soft[i]) * share
      }
    }
  }
}

/**
 * Night sky around a clip: the soft colours of the painting, led over from the clip's own at
 * its edge, with the clip's fine weave on them and the painted stars.
 * @param settings outline, stars: how much brighter a star is than the sky, lead: how far the
 *   clip's colours reach, weave: a box of empty sky in the clip whose sides are multiples of 4,
 *   moon: { at: its middle in the clip, reach: how far it glows }
 * @returns RGB bytes, and which cells they are for
 */
export function nightSky(clip, shape, { pixels, palette }, settings) {
  const [W, H] = shape.grid
  const [ax, ay] = shape.at
  const { width: w, height: h, median } = clip
  const { stars = 45, lead = 70, weave, moon } = settings
  const area = outlineMask(settings.outline, W, H)
  const all = new Uint8Array(W * H).fill(1)
  const spots = grow(brightSpots(all, { width: W, height: H, pixels, palette }, stars), W, H, 1)
  const rgb = new Float32Array(W * H * 3)
  pixels.forEach((color, i) => rgb.set(palette.rgb[color], i * 3))
  const rough = smoothOver(rgb, all, W, H, 6)
  const plain = area.map((on, i) =>
    on && !spots[i] && light(rgb, i * 3) > light(rough, i * 3) * 0.72 ? 1 : 0,
  )
  const soft = smoothOver(rgb, plain, W, H, 5)
  // The clip's sky, without its stars, and what its weave adds to it.
  const own = Float32Array.from(median)
  const calm = smoothOver(own, new Uint8Array(w * h).fill(1), w, h, 3)
  const clear = new Uint8Array(w * h).map((_, i) =>
    Math.abs(light(own, i * 3) - light(calm, i * 3)) < 45 ? 1 : 0,
  )
  const base = smoothOver(own, clear, w, h, 4)
  // Smoothing drags the edge towards what is further in; what it missed is added back.
  for (let round = 0; round < 2; round++) {
    const missed = smoothOver(
      own.map((v, i) => v - base[i]),
      clear,
      w,
      h,
      3,
    )
    missed.forEach((v, i) => (base[i] += v))
  }
  // The weave repeats every four cells, so whole steps of its box keep it unbroken.
  const within = (v, lo, hi) => lo + ((((v - lo) % (hi - lo)) + hi - lo) % (hi - lo))
  if (moon) moonlight(soft, { ...clip, base }, shape, moon)
  const out = Buffer.alloc(W * H * 3)
  area.forEach((on, i) => {
    if (!on) return
    const [x, y] = [(i % W) - ax, Math.floor(i / W) - ay]
    const [ex, ey] = [Math.max(0, Math.min(w - 1, x)), Math.max(0, Math.min(h - 1, y))]
    const edge = (ey * w + ex) * 3
    // The first place outside the clip on the way here.
    const join = ((ey + ay + Math.sign(y - ey)) * W + ex + ax + Math.sign(x - ex)) * 3
    const near = Math.max(0, 1 - Math.hypot(x - ex, y - ey) / lead) ** 2
    const from = within(y, weave[1], weave[3]) * w + within(x, weave[0], weave[2])
    const much = Math.min(1.5, light(soft, i * 3) / Math.max(1, light(base, from * 3)))
    for (let c = 0; c < 3; c++) {
      let v = soft[i * 3 + c] + (base[edge + c] - soft[join + c]) * near
      if (clear[from]) v += (own[from * 3 + c] - base[from * 3 + c]) * much
      if (spots[i]) v += Math.max(0, rgb[i * 3 + c] - soft[i * 3 + c])
      out[i * 3 + c] = Math.max(0, Math.min(255, Math.round(v)))
    }
  })
  return { area, rgb: out }
}