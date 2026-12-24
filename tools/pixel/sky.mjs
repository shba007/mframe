/**
 * Joins added sky to a clip's own sky without a line. Close to the join the added sky takes on
 * the clip's colours, and what was behind a crown is filled in softly from all around it.
 */
import { random } from './random.mjs'

/** Lets the sky grow into the pixels beside it that look like sky, up to `reach` pixels away. */
export function growSky(area, alike, w, h, reach) {
  const out = Uint8Array.from(area)
  let edge = []
  out.forEach((on, i) => on && edge.push(i))
  for (let step = 0; step < reach && edge.length; step++) {
    const next = []
    for (const i of edge) {
      const x = i % w
      for (const to of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (to < 0 || to >= w * h || out[to] || !alike[to]) continue
        out[to] = 1
        next.push(to)
      }
    }
    edge = next
  }
  return out
}

/** Spreads known values smoothly over the `open` pixels. Pixels outside `area` play no part. */
function spread(values, open, area, w, h, rounds) {
  const cells = []
  open.forEach((on, i) => on && cells.push(i))
  const near = cells.map((i) => {
    const x = i % w
    const all = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w < w * h ? i + w : -1]
    return all.filter((p) => p >= 0 && area[p])
  })
  // Steps past the average settle much sooner.
  for (let round = 0; round < rounds; round++)
    for (let n = 0; n < cells.length; n++) {
      if (!near[n].length) continue
      let sum = 0
      for (const p of near[n]) sum += values[p]
      values[cells[n]] += 1.9 * (sum / near[n].length - values[cells[n]])
    }
}

/** Soft random streaks, longer than they are high, between -1 and 1. */
function streaks(w, h, seed) {
  const next = random(seed)
  const out = new Float32Array(w * h)
  for (const [sx, sy, share] of [
    [34, 9, 0.6],
    [9, 3, 0.4],
  ]) {
    const [cols, rows] = [Math.ceil(w / sx) + 2, Math.ceil(h / sy) + 2]
    const dots = Float32Array.from({ length: cols * rows }, () => next() * 2 - 1)
    const ease = (t) => t * t * (3 - 2 * t)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const [u, v] = [x / sx, y / sy]
        const at = Math.floor(v) * cols + Math.floor(u)
        const [a, b] = [ease(u % 1), ease(v % 1)]
        const top = dots[at] * (1 - a) + dots[at + 1] * a
        const low = dots[at + cols] * (1 - a) + dots[at + cols + 1] * a
        out[y * w + x] += share * (top * (1 - b) + low * b)
      }
  }
  return out
}

/**
 * @param art     { width, height, pixels } with colour numbers of `palette`
 * @param sky     mask of the added sky
 * @param hole    mask of the part of it that nothing is known about
 * @param joins   [{ x, side, colors }]: the first added column, the way the added part goes
 *                (-1 or 1) and the clip's colour [r, g, b] beside it for each row
 * @param colors  the colour numbers the sky may have
 */
export function blendSky(art, { sky, hole, joins, palette, colors, reach = 170, seed = 1 }) {
  const { width: w, height: h, pixels } = art
  const own = colors.map((c) => palette.rgb[c])
  const planes = [0, 1, 2].map((c) => Float32Array.from(pixels, (p) => palette.rgb[p][c]))
  for (const plane of planes) spread(plane, hole, sky, w, h, 400)
  const change = new Float32Array(w * h)
  const touched = Uint8Array.from(hole)
  hole.forEach((on, i) => on && (change[i] = 1))
  for (const { x: start, side, colors: beside } of joins) {
    const open = new Uint8Array(w * h)
    for (let y = 0; y < h; y++)
      for (let d = 1; d < reach; d++) {
        const x = start + side * d
        if (x >= 0 && x < w && sky[y * w + x]) open[y * w + x] = 1
      }
    planes.forEach((plane, c) => {
      const off = new Float32Array(w * h)
      for (let y = 0; y < h; y++) {
        const at = y * w + start
        if (sky[at] && beside[y]) off[at] = beside[y][c] - plane[at]
        else if (sky[at]) open[at] = 1
      }
      spread(off, open, sky, w, h, 500)
      for (let i = 0; i < off.length; i++) plane[i] += off[i]
    })
    // Ragged edges further in, but none right at the join, where the colours must meet.
    for (let i = 0; i < open.length; i++) {
      const far = Math.abs((i % w) - start) / reach
      if (!sky[i] || far >= 1) continue
      touched[i] = 1
      change[i] = Math.max(change[i], Math.min(1, far * 6) * (1 - far))
    }
  }
  const ragged = streaks(w, h, seed)
  return pixels.map((was, i) => {
    if (!sky[i] || !touched[i]) return was
    let [best, least] = [was, Infinity]
    own.forEach((rgb, n) => {
      let sum = 0
      for (let c = 0; c < 3; c++) sum += (rgb[c] - planes[c][i] - 5 * ragged[i] * change[i]) ** 2
      if (sum < least) [best, least] = [colors[n], sum]
    })
    return best
  })
}