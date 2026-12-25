/**
 * A tree crown that moves as separate leaf clusters, so that a gust passes through it and
 * opens the dark gaps between them. The clusters are cut out of the painting. A painted
 * crown without readable clusters is drawn anew instead: give `colors`.
 */
import { fillBehind, grow } from '../layers.mjs'
import { TAU } from '../motion.mjs'
import { parseHex } from '../palette.mjs'
import { cellNoise, random } from '../random.mjs'

const LEAVES = [['##', '#.'], ['.#', '##'], ['##'], ['#', '#'], ['##', '.#'], ['#.', '##'], ['#']]

/** Averages `values` over the masked pixels in a square around each pixel. */
function blur(values, mask, w, h, radius) {
  const pass = (from, step, length, lines, lineStep) => {
    const out = new Float32Array(from.length)
    for (let l = 0; l < lines; l++)
      for (let i = 0, sum = 0; i < length + radius; i++) {
        if (i < length) sum += from[l * lineStep + i * step]
        if (i > radius * 2) sum -= from[l * lineStep + (i - radius * 2 - 1) * step]
        if (i >= radius) out[l * lineStep + (i - radius) * step] = sum
      }
    return out
  }
  const both = (v) => pass(pass(v, 1, w, h, w), w, h, w, 1)
  const total = both(values.map((v, i) => (mask[i] ? v : 0)))
  const count = both(Float32Array.from(mask))
  return total.map((v, i) => (count[i] ? v / count[i] : 0))
}

/**
 * @param settings
 *   layer    the crown, without the trunk
 *   gaps     share of the crown that is dark gap and stands still (default 0.3)
 *   colors   draws the crown: 4 to 8 "#rrggbb", from the darkest gap to the sunlit rim
 *   size     radius of a cluster in art pixels (default 8)
 *   light    [x, y] towards the light; [-1, -1] is the upper left
 *   follow   how much the light of the painting counts, against the round shape (0 to 1)
 *   amount   the furthest a cluster moves, in art pixels
 *   flutter  small movement of every cluster by itself, in art pixels
 */
export function canopy(scene, settings) {
  const { width: w, height: h, wind, seed } = scene
  const { amount = 2.4, flutter = 0.5 } = settings
  const mask = scene.layer(settings.layer)
  const inside = grow(mask, w, h, -3)
  const next = random(seed)
  const { list, lighter, backing, gap } = (settings.colors ? drawn : cut)(
    scene,
    settings,
    mask,
    next,
  )
  let [top, bottom] = [h, 0]
  for (const { y } of list) [top, bottom] = [Math.min(top, y), Math.max(bottom, y)]
  for (const c of list) {
    const high = 1 - (c.y - top) / Math.max(1, bottom - top)
    const edge = inside[Math.round(c.y) * w + Math.round(c.x)] ? 0.75 : 1
    Object.assign(c, {
      own: next(),
      times: 1 + Math.floor(next() * 3),
      give: edge * (0.6 + 0.4 * high),
    })
  }
  // Lower clusters hang in front, so their lit tops stand against the shade above them.
  list.sort((a, b) => a.y - b.y)

  const start = list.map((c) => (scene.rest ? wind(c.x, c.y, -0.02 * c.own) : 0))
  return (frame, t) => {
    for (let i = 0; i < frame.length; i++) if (inside[i] || gap?.[i]) frame[i] = backing[i]
    list.forEach((c, n) => {
      const gust = wind(c.x, c.y, t - 0.02 * c.own) - start[n]
      const own =
        (Math.sin(TAU * (c.times * t + c.own)) - (scene.rest ? Math.sin(TAU * c.own) : 0)) * flutter
      const dx = Math.round(amount * c.give * gust + own)
      const dy = Math.round(amount * 0.35 * c.give * Math.max(0, gust) + own * 0.5)
      for (const p of c.pixels) {
        const [x, y] = [p.x + dx, p.y + dy]
        if (x < 0 || y < 0 || x >= w || y >= h) continue
        // A gust turns some leaves over, and they catch the light.
        frame[y * w + x] = gust > 0.25 + p.own * 1.2 ? lighter[p.color] : p.color
      }
    })
  }
}

/** Cuts the painted crown along the dark valleys between its lit clusters. */
function cut({ width: w, height: h, painted, palette }, settings, mask) {
  const { size = 8, gaps = 0.3 } = settings
  const light = Float32Array.from(painted, (c) => palette.lab[c][0])
  const soft = blur(light, mask, w, h, Math.max(1, Math.round(size / 3)))
  const levels = soft.filter((_, i) => mask[i]).toSorted()
  const dark = levels[Math.floor(levels.length * gaps)]
  const isLeaf = mask.map((on, i) => (on && soft[i] > dark ? 1 : 0))

  // Every pixel belongs to the lightest place that is reached by always going up.
  const peak = new Int32Array(w * h).fill(-1)
  const climb = (start) => {
    const way = []
    let at = start
    while (peak[at] < 0) {
      way.push(at)
      let best = at
      for (let j = -1; j <= 1; j++)
        for (let i = -1; i <= 1; i++) {
          const x = (at % w) + i
          const to = at + j * w + i
          if (x < 0 || x >= w || to < 0 || to >= w * h || !mask[to]) continue
          if (soft[to] > soft[best] || (soft[to] === soft[best] && to < best)) best = to
        }
      if (best === at) peak[at] = at
      else at = best
    }
    for (const i of way) peak[i] = peak[at]
  }
  const clusters = new Map()
  isLeaf.forEach((on, i) => {
    if (!on) return
    climb(i)
    const pixels = clusters.get(peak[i]) ?? []
    const [x, y] = [i % w, Math.floor(i / w)]
    pixels.push({ x, y, color: painted[i], own: cellNoise(x >> 1, y >> 1, 11) })
    clusters.set(peak[i], pixels)
  })
  const list = [...clusters].map(([at, pixels]) => ({ x: at % w, y: Math.floor(at / w), pixels }))
  const gap = mask.map((on, i) => (on && !isLeaf[i] ? 1 : 0))
  const shade = fillBehind(
    { width: w, height: h, pixels: painted },
    gap.map((on) => 1 - on),
  )
  // Next to a gap, a cluster that moves away shows more of the gap. Where two clusters touch
  // there is no gap, and the painting stays behind them, or they would seem to crack.
  const opens = grow(gap, w, h, 2)
  const backing = painted.map((c, i) => (opens[i] ? shade[i] : c))
  // Leaves only take on colours the crown has plenty of, never that of a stray highlight.
  const uses = new Uint32Array(256)
  for (const { pixels } of list) for (const { color } of pixels) uses[color]++
  const enough = 0.01 * uses.reduce((sum, n) => sum + n)
  const lighter = palette.shade(0.05).map((to, from) => (uses[to] > enough ? to : from))
  return { list, backing, gap, lighter }
}

/** Draws clusters of small leaf shapes that follow the painted crown's outline and light. */
function drawn({ width: w, height: h, painted, palette, seed }, settings, mask, next) {
  const { size = 8, light = [-0.7, -1], follow = 0.4 } = settings
  const tones = settings.colors.map((hex) => palette.nearest(...parseHex(hex)))
  const last = tones.length - 1
  const reach = Math.hypot(...light)
  const [lx, ly] = [light[0] / reach, light[1] / reach]

  let [left, top, right, bottom] = [w, h, 0, 0]
  mask.forEach((on, i) => {
    if (!on) return
    const [x, y] = [i % w, Math.floor(i / w)]
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  })
  const soft = blur(
    Float32Array.from(painted, (c) => palette.lab[c][0]),
    mask,
    w,
    h,
    size,
  )
  let [low, high] = [1, 0]
  mask.forEach((on, i) => {
    if (!on) return
    low = Math.min(low, soft[i])
    high = Math.max(high, soft[i])
  })
  /** How much light a place gets, from 0 to 1. */
  const lightAt = (x, y) => {
    const nx = (2 * (x - left)) / Math.max(1, right - left) - 1
    const ny = (2 * (y - top)) / Math.max(1, bottom - top) - 1
    const round = 0.5 + 0.5 * (nx * lx + ny * ly)
    const own = (soft[y * w + x] - low) / Math.max(0.001, high - low)
    return round * (1 - follow) + own * follow
  }

  const list = []
  const [stepX, stepY] = [size * 1.25, size * 0.95]
  for (let row = 0, y = top; y <= bottom + stepY; y += stepY, row++)
    for (let x = left - stepX * (row % 2) * 0.5; x <= right + stepX; x += stepX) {
      const cx = Math.round(x + (next() - 0.5) * stepX * 0.8)
      const cy = Math.round(y + (next() - 0.5) * stepY * 0.8)
      if (cx < 0 || cy < 0 || cx >= w || cy >= h || !mask[cy * w + cx]) continue
      const radius = size * (0.75 + next() * 0.5)
      const lit = lightAt(cx, cy)
      const leaves = []
      for (let n = 0; n < radius * radius * 1.5; n++) {
        const [angle, far] = [next() * TAU, Math.sqrt(next())]
        const [ox, oy] = [Math.cos(angle) * far, Math.sin(angle) * far]
        const [px, py] = [Math.round(cx + ox * radius * 1.15), Math.round(cy + oy * radius * 0.85)]
        if (px < 0 || py < 0 || px >= w || py >= h || !mask[py * w + px]) continue
        const facing = ox * lx + oy * ly
        const level = 0.08 + lit * 0.62 + facing * 0.34 + (next() - 0.5) * 0.2
        leaves.push({
          x: px,
          y: py,
          facing,
          tone: Math.max(0, Math.min(last, Math.round(level * last))),
          shape: LEAVES[Math.floor(next() * LEAVES.length)],
        })
      }
      // The sunlit leaves lie on top.
      leaves.sort((a, b) => a.facing - b.facing)
      const pixels = leaves.flatMap(({ x: px, y: py, tone, shape }) => {
        const own = next()
        return shape.flatMap((line, j) =>
          line
            .split('')
            .flatMap((on, i) =>
              on === '#' ? [{ x: px + i, y: py + j, color: tones[tone], own }] : [],
            ),
        )
      })
      list.push({ x: cx, y: cy, pixels })
    }
  const backing = Uint8Array.from(painted, (_, i) =>
    cellNoise((i % w) >> 1, Math.floor(i / w) >> 1, seed) > 0.8 ? tones[1] : tones[0],
  )
  const lighter = Uint8Array.from({ length: 256 }, (_, c) => {
    const at = tones.indexOf(c)
    return at < 0 ? c : tones[Math.min(last, at + 1)]
  })
  return { list, backing, lighter }
}