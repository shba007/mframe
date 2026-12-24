/** The parts of a scene that move or must stay clean, as masks on the art grid. */

import { parseHex, toLab } from './palette.mjs'

/** Shrinks a cut-out (any non-black pixel counts) to one yes or no per art cell. */
export function maskToGrid({ width, height, data }, w, h) {
  const mask = new Uint8Array(w * h)
  const [sx, sy] = [width / w, height / h]
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let hits = 0
      let count = 0
      for (let j = Math.floor(y * sy); j < (y + 1) * sy; j++)
        for (let i = Math.floor(x * sx); i < (x + 1) * sx; i++, count++)
          if (data[(j * width + i) * 3]) hits++
      mask[y * w + x] = hits * 2 >= count ? 1 : 0
    }
  return mask
}

/** Fills the area inside `points`, given as fractions of the picture. */
export function polygonMask(points, w, h) {
  const mask = new Uint8Array(w * h)
  const at = points.map(([x, y]) => [x * w, y * h])
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let inside = false
      for (let i = 0, j = at.length - 1; i < at.length; j = i++) {
        const [[xi, yi], [xj, yj]] = [at[i], at[j]]
        if (
          yi > y + 0.5 !== yj > y + 0.5 &&
          x + 0.5 < ((xj - xi) * (y + 0.5 - yi)) / (yj - yi) + xi
        )
          inside = !inside
      }
      if (inside) mask[y * w + x] = 1
    }
  return mask
}

export function grow(mask, w, h, by) {
  let from = mask
  for (let round = 0; round < Math.abs(by); round++) {
    const out = from.slice()
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const at = y * w + x
        const sides = [x > 0 && at - 1, x < w - 1 && at + 1, y > 0 && at - w, y < h - 1 && at + w]
        if (by > 0) out[at] = from[at] || sides.some((s) => s !== false && from[s]) ? 1 : 0
        else out[at] = from[at] && sides.every((s) => s === false || from[s]) ? 1 : 0
      }
    from = out
  }
  return from
}

/** Takes out what has the colours of another part, such as sky seen through leaves. */
export function withoutColorsOf(mask, other, art, share = 0.01) {
  const counts = new Map()
  let total = 0
  other.forEach((on, i) => {
    if (!on || mask[i]) return
    counts.set(art.pixels[i], (counts.get(art.pixels[i]) ?? 0) + 1)
    total++
  })
  return mask.map((on, i) => (on && (counts.get(art.pixels[i]) ?? 0) < total * share ? 1 : 0))
}

/** Takes out what is close to the given colours, such as pale sky in the holes of a crown. */
export function withoutColors(mask, colors, { pixels, palette }, reach = 0.05) {
  const out = new Set()
  palette.lab.forEach(([L, a, b], i) => {
    for (const hex of colors) {
      const lab = toLab(...parseHex(hex))
      if (Math.hypot(lab[0] - L, lab[1] - a, lab[2] - b) < reach) out.add(i)
    }
  })
  return mask.map((on, i) => (on && !out.has(pixels[i]) ? 1 : 0))
}

/** What is behind a part: its area is filled in from the closest pixels around it. */
export function fillBehind({ width: w, height: h, pixels }, mask) {
  const out = pixels.slice()
  const known = mask.map((on) => (on ? 0 : 1))
  let edge = []
  for (let i = 0; i < known.length; i++) if (known[i]) edge.push(i)
  while (edge.length) {
    const next = []
    for (const at of edge) {
      const x = at % w
      const y = (at - x) / w
      for (const [i, j] of [
        [x - 1, y],
        [x + 1, y],
        [x, y - 1],
        [x, y + 1],
      ]) {
        const to = j * w + i
        if (i < 0 || j < 0 || i >= w || j >= h || known[to]) continue
        known[to] = 1
        out[to] = out[at]
        next.push(to)
      }
    }
    edge = next
  }
  return out
}