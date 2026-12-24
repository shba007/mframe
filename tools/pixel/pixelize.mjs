/** Turns a painting into pixel art: one palette colour per cell of the art grid. */

/** Averages `scale` × `scale` cells, for choosing colours. */
export function shrink({ width, height, data }, scale) {
  const w = width / scale
  const h = height / scale
  const out = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 3; c++) {
        let sum = 0
        for (let j = 0; j < scale; j++)
          for (let i = 0; i < scale; i++)
            sum += data[((y * scale + j) * width + x * scale + i) * 3 + c]
        out[(y * w + x) * 3 + c] = Math.round(sum / scale ** 2)
      }
  return { width: w, height: h, data: out }
}

/** Every cell takes the colour most of it has, so edges stay hard and nothing is mixed. */
export function toGrid({ width, height, data }, scale, palette) {
  const w = width / scale
  const h = height / scale
  const pixels = new Uint8Array(w * h)
  const votes = new Uint8Array(palette.size)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      votes.fill(0)
      let best = 0
      for (let j = 0; j < scale; j++)
        for (let i = 0; i < scale; i++) {
          const at = ((y * scale + j) * width + x * scale + i) * 3
          const color = palette.nearest(data[at], data[at + 1], data[at + 2])
          if (++votes[color] > votes[best]) best = color
        }
      pixels[y * w + x] = best
    }
  return { width: w, height: h, pixels }
}

function mostCommon(pixels, width, height, x, y, radius, inside) {
  const votes = new Map()
  let best = pixels[y * width + x]
  for (let j = Math.max(0, y - radius); j <= Math.min(height - 1, y + radius); j++)
    for (let i = Math.max(0, x - radius); i <= Math.min(width - 1, x + radius); i++) {
      const at = j * width + i
      if (inside && !inside[at]) continue
      const n = (votes.get(pixels[at]) ?? 0) + 1
      votes.set(pixels[at], n)
      if (n > (votes.get(best) ?? 0)) best = pixels[at]
    }
  return best
}

/** Removes single stray pixels that only differ a little; strong ones are detail. */
export function removeSpecks({ width, height, pixels }, palette, contrast = 0.09) {
  const out = pixels.slice()
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * width + x
      const own = pixels[at]
      let alone = true
      for (let j = Math.max(0, y - 1); alone && j <= Math.min(height - 1, y + 1); j++)
        for (let i = Math.max(0, x - 1); i <= Math.min(width - 1, x + 1); i++)
          if ((i !== x || j !== y) && pixels[j * width + i] === own) alone = false
      if (!alone) continue
      const other = mostCommon(pixels, width, height, x, y, 1)
      const [p, q] = [palette.lab[own], palette.lab[other]]
      if (Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < contrast) out[at] = other
    }
  return { width, height, pixels: out }
}

/** Turns colours that are hardly different into the one used most, to avoid faint edges. */
function joinColors(pixels, mask, palette, merge) {
  const counts = new Map()
  pixels.forEach((c, i) => mask[i] && counts.set(c, (counts.get(c) ?? 0) + 1))
  const kept = []
  const to = new Map()
  for (const [color] of [...counts].toSorted((a, b) => b[1] - a[1])) {
    const [L, a, b] = palette.lab[color]
    const twin = kept.find((k) => {
      const lab = palette.lab[k]
      return Math.hypot(lab[0] - L, lab[1] - a, lab[2] - b) < merge
    })
    if (twin === undefined) kept.push(color)
    to.set(color, twin ?? color)
  }
  return pixels.map((c, i) => (mask[i] ? to.get(c) : c))
}

/**
 * Cleans an area that should be made of large flat shapes, such as the sky: patches with
 * fewer than `smallest` pixels join the colour around them. The edges of the shapes that
 * stay are not touched, so they keep their ragged, hand-drawn look.
 */
export function flatten(art, mask, palette, { smallest = 14, merge = 0.035 } = {}) {
  const { width: w, height: h } = art
  const out = joinColors(art.pixels, mask, palette, merge)
  const sides = (at) => {
    const x = at % w
    return [x > 0 ? at - 1 : -1, x < w - 1 ? at + 1 : -1, at - w, at + w < w * h ? at + w : -1]
  }
  // From tiny to small, so that a group of specks can become one shape first.
  for (let limit = 2; limit < smallest * 2; limit *= 2) {
    const seen = new Uint8Array(w * h)
    for (let start = 0; start < out.length; start++) {
      if (!mask[start] || seen[start]) continue
      const patch = [start]
      const around = new Map()
      seen[start] = 1
      for (let i = 0; i < patch.length; i++)
        for (const to of sides(patch[i])) {
          if (to < 0 || !mask[to]) continue
          if (out[to] !== out[start]) around.set(out[to], (around.get(out[to]) ?? 0) + 1)
          else if (!seen[to]) {
            seen[to] = 1
            patch.push(to)
          }
        }
      if (patch.length >= Math.min(limit, smallest) || !around.size) continue
      const [color] = [...around].reduce((a, b) => (b[1] > a[1] ? b : a))
      for (const i of patch) out[i] = color
    }
  }
  return { width: w, height: h, pixels: out }
}