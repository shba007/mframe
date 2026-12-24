/**
 * Joins the model's picture and the original. The model redraws everything and can shift
 * it by a few pixels, so its picture is lined up with the original, its colours are fitted
 * to it, and the original's own pixels are put back on top.
 */
export const FEATHER = 24
// How far from the seam the last bit of tone difference is faded out.
const TONE_REACH = 420

const luma = (d, i) => d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const smooth = (t) => t * t * (3 - 2 * t)

/** Edge strength on a small copy; edges line up reliably even when tones differ. */
function edgeMap(image, box, step) {
  const w = Math.floor(box.width / step)
  const h = Math.floor(box.height / step)
  const grey = new Float32Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let sum = 0
      for (let j = 0; j < step; j++)
        for (let i = 0; i < step; i++)
          sum += luma(image.data, ((box.y + y * step + j) * image.width + box.x + x * step + i) * 3)
      grey[y * w + x] = sum / (step * step)
    }
  return { w, h, grey }
}

/** How alike two pictures are at the given shift and zoom: 1 is the same, 0 unrelated. */
function likeness(a, b, scale, dx, dy) {
  let n = 0
  let sa = 0
  let sb = 0
  let saa = 0
  let sbb = 0
  let sab = 0
  const cx = a.w / 2
  const cy = a.h / 2
  const skip = Math.max(1, Math.round(Math.sqrt((a.w * a.h) / 9000)))
  for (let y = 0; y < a.h; y += skip)
    for (let x = 0; x < a.w; x += skip) {
      const u = cx + (x - cx) * scale + dx
      const v = cy + (y - cy) * scale + dy
      const x0 = Math.floor(u)
      const y0 = Math.floor(v)
      if (x0 < 0 || y0 < 0 || x0 + 1 >= b.w || y0 + 1 >= b.h) continue
      const fx = u - x0
      const fy = v - y0
      const i = y0 * b.w + x0
      const q =
        (b.grey[i] * (1 - fx) + b.grey[i + 1] * fx) * (1 - fy) +
        (b.grey[i + b.w] * (1 - fx) + b.grey[i + b.w + 1] * fx) * fy
      const p = a.grey[y * a.w + x]
      n++
      sa += p
      sb += q
      saa += p * p
      sbb += q * q
      sab += p * q
    }
  if (n < 50) return -1
  const va = saa - (sa * sa) / n
  const vb = sbb - (sb * sb) / n
  // Two flat pictures match; one flat and one detailed picture do not.
  if (va < n && vb < n) return 1
  return va < 1 || vb < 1 ? 0 : (sab - (sa * sb) / n) / Math.sqrt(va * vb)
}

/** Finds the small shift and zoom that puts the model's copy of the original on the original. */
export function alignTo(original, painted, box) {
  const step = 4
  const a = edgeMap(original, { x: 0, y: 0, width: box.width, height: box.height }, step)
  const b = edgeMap(painted, box, step)
  let best = { scale: 1, dx: 0, dy: 0, score: likeness(a, b, 1, 0, 0) }
  // Prefers "not moved" unless moving is clearly better, for pictures with little detail.
  best.rank = best.score + 0.002
  const visit = (scale, dx, dy) => {
    const score = likeness(a, b, scale, dx, dy)
    if (score > best.rank) best = { scale, dx, dy, score, rank: score }
  }
  for (const scale of [0.95, 0.965, 0.98, 0.99, 1, 1.01, 1.02, 1.035, 1.05])
    for (let dy = -12; dy <= 12; dy += 2) for (let dx = -12; dx <= 12; dx += 2) visit(scale, dx, dy)
  for (const [ds, d] of [
    [0.005, 1],
    [0.0025, 0.5],
    [0.00125, 0.25],
    [0.0006, 0.125],
  ])
    for (let round = 0; round < 3; round++) {
      const from = best
      for (const s of [-ds, 0, ds])
        for (const y of [-d, 0, d])
          for (const x of [-d, 0, d]) visit(from.scale + s, from.dx + x, from.dy + y)
      if (best === from) break
    }
  return { scale: best.scale, dx: best.dx * step, dy: best.dy * step, score: best.score }
}

/**
 * Changes along one direction. This drops what looks the same all along the added part,
 * such as a horizon or a soft sky, and keeps the shapes that only a copy would repeat.
 */
function changes({ w, h, grey }, axis) {
  const next = axis === 'x' ? 2 : 2 * w
  const out = new Float32Array(w * h)
  for (let y = 0; y < (axis === 'y' ? h - 2 : h); y++)
    for (let x = 0; x < (axis === 'x' ? w - 2 : w); x++)
      out[y * w + x] = grey[y * w + x + next] - grey[y * w + x]
  return { w, h, grey: out }
}

function cut(map, x0, y0, w, h) {
  const grey = new Float32Array(w * h)
  for (let y = 0; y < h; y++)
    grey.set(map.grey.subarray((y + y0) * map.w + x0, (y + y0) * map.w + x0 + w), y * w)
  return { w, h, grey }
}

/** How much the added part looks like a second copy of the original: 1 is a copy. */
export function findCopy(original, image, plan) {
  const { box, axis } = plan
  const step = 10
  const map = (img, area) => changes(edgeMap(img, area, step), axis)
  const whole = map(image, { x: 0, y: 0, width: image.width, height: image.height })
  const own = map(original, { x: 0, y: 0, width: box.width, height: box.height })
  const wide = axis === 'x'
  const [size, total] = wide ? [own.w, whole.w] : [own.h, whole.h]
  const across = wide ? Math.min(own.h, whole.h) : Math.min(own.w, whole.w)
  const start = (wide ? box.x : box.y) / step
  const found = []
  // Slides the original over the added part on both sides of it.
  for (let at = Math.round(-size / 2); at <= total - size / 2; at++) {
    const from = Math.max(0, at)
    const to = Math.min(total, at + size)
    for (const [a, b] of [
      [from, Math.min(to, Math.floor(start))],
      [Math.max(from, Math.ceil(start + size)), to],
    ]) {
      const n = b - a
      // Smaller parts are often alike by chance.
      if (n < size * 0.7 || n * across < 1500) continue
      const [p, q] = wide
        ? [cut(own, a - at, 0, n, across), cut(whole, a, 0, n, across)]
        : [cut(own, 0, a - at, across, n), cut(whole, 0, a, across, n)]
      // A plain backdrop looks the same everywhere and is not a copy.
      if (p.grey.reduce((t, v) => t + v * v, 0) / p.grey.length < 9) continue
      found.push({ p, q, score: likeness(p, q, 1, 0, 0) })
    }
  }
  let best = 0
  for (const { p, q } of found.toSorted((a, b) => b.score - a.score).slice(0, 8))
    for (const scale of [0.96, 0.98, 1, 1.02, 1.04])
      for (let dy = -1; dy <= 1; dy += 0.5)
        for (let dx = -1; dx <= 1; dx += 0.5) best = Math.max(best, likeness(p, q, scale, dx, dy))
  return best
}

/** Moves the painted picture into place. Away from the seam the move fades out, so the outer edge stays put. */
function warp(painted, plan, move) {
  const { target, box, margin } = plan
  const out = Buffer.allocUnsafe(target.width * target.height * 3)
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  const outside = (v, from, size, total) => {
    if (v < from) return (from - v) / Math.max(1, from)
    const end = from + size - 1
    return v > end ? (v - end) / Math.max(1, total - 1 - end) : 0
  }
  for (let y = 0; y < target.height; y++)
    for (let x = 0; x < target.width; x++) {
      const away = Math.max(
        outside(x, box.x, box.width, target.width),
        outside(y, box.y, box.height, target.height),
      )
      const keep = 1 - smooth(clamp(away, 0, 1))
      const u = x + ((x - cx) * (move.scale - 1) + move.dx) * keep + margin.x
      const v = y + ((y - cy) * (move.scale - 1) + move.dy) * keep + margin.y
      const px = clamp(u, 0, painted.width - 1.001)
      const py = clamp(v, 0, painted.height - 1.001)
      const x0 = Math.floor(px)
      const y0 = Math.floor(py)
      const fx = px - x0
      const fy = py - y0
      const i = (y0 * painted.width + x0) * 3
      const j = i + painted.width * 3
      const to = (y * target.width + x) * 3
      for (let c = 0; c < 3; c++)
        out[to + c] = Math.round(
          (painted.data[i + c] * (1 - fx) + painted.data[i + 3 + c] * fx) * (1 - fy) +
            (painted.data[j + c] * (1 - fx) + painted.data[j + 3 + c] * fx) * fy,
        )
    }
  return { ...target, data: out }
}

/**
 * The colour change that turns the model's copy of the original into the original, as one
 * row of [r, g, b, constant] per channel. Channels are mixed because the model often makes
 * colours greyer, which no brightness change can undo.
 */
export function fitColours(original, placed, box) {
  const sums = Array.from({ length: 4 }, () => [0, 0, 0, 0, 0, 0, 0])
  let n = 0
  for (let y = 0; y < box.height; y += 3)
    for (let x = 0; x < box.width; x += 3) {
      const i = (y * box.width + x) * 3
      const j = ((y + box.y) * placed.width + x + box.x) * 3
      const from = [placed.data[j], placed.data[j + 1], placed.data[j + 2], 1]
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) sums[r][c] += from[r] * from[c]
        for (let c = 0; c < 3; c++) sums[r][4 + c] += from[r] * original.data[i + c]
      }
      n++
    }
  // Leans towards "no change", so that a picture of one colour gives no wild result.
  for (let r = 0; r < 3; r++) {
    sums[r][r] += n * 20
    sums[r][4 + r] += n * 20
  }
  // Solves for all three channels at once.
  for (let r = 0; r < 4; r++) {
    const pivot = sums[r][r]
    for (let c = r; c < 7; c++) sums[r][c] /= pivot
    for (let other = 0; other < 4; other++) {
      if (other === r) continue
      const factor = sums[other][r]
      for (let c = r; c < 7; c++) sums[other][c] -= factor * sums[r][c]
    }
  }
  return [0, 1, 2].map((c) => sums.map((row) => row[4 + c]))
}

/** Tone still missing along one seam, averaged so that no detail is carried outwards. */
function seamTone(original, placed, box, side) {
  const vertical = side === 'left' || side === 'right'
  const length = vertical ? box.height : box.width
  const depth = 16
  const raw = Array.from({ length }, (_, k) => {
    const sum = [0, 0, 0]
    for (let d = 0; d < depth; d++) {
      const x = side === 'left' ? d : side === 'right' ? box.width - 1 - d : k
      const y = side === 'top' ? d : side === 'bottom' ? box.height - 1 - d : k
      const i = (y * box.width + x) * 3
      const j = ((y + box.y) * placed.width + x + box.x) * 3
      for (let c = 0; c < 3; c++) sum[c] += (original.data[i + c] - placed.data[j + c]) / depth
    }
    return sum
  })
  const radius = 24
  return raw.map((_, k) => {
    const near = raw.slice(Math.max(0, k - radius), k + radius + 1)
    return [0, 1, 2].map((c) => clamp(near.reduce((t, v) => t + v[c], 0) / near.length, -64, 64))
  })
}

/** Returns the finished picture, plus what `verify` needs to judge it. */
export function compose(original, painted, plan) {
  const { box, target, margin } = plan
  const onCanvas = { ...box, x: box.x + margin.x, y: box.y + margin.y }
  const move = alignTo(original, painted, onCanvas)
  const placed = warp(painted, plan, move)
  const colours = fitColours(original, placed, box)
  const { data } = placed
  for (let i = 0; i < data.length; i += 3) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
    for (let c = 0; c < 3; c++) {
      const m = colours[c]
      data[i + c] = clamp(Math.round(m[0] * r + m[1] * g + m[2] * b + m[3]), 0, 255)
    }
  }
  const gap = {
    left: box.x,
    right: target.width - box.x - box.width,
    top: box.y,
    bottom: target.height - box.y - box.height,
  }
  const sides = Object.keys(gap).filter((side) => gap[side] > 0)
  const tones = Object.fromEntries(sides.map((s) => [s, seamTone(original, placed, box, s)]))
  const out = Buffer.from(data)
  let seamError = 0
  let seamCount = 0
  for (let y = 0; y < target.height; y++)
    for (let x = 0; x < target.width; x++) {
      const at = (y * target.width + x) * 3
      const inX = x - box.x
      const inY = y - box.y
      const inside = inX >= 0 && inY >= 0 && inX < box.width && inY < box.height
      // Distance to each seam: positive in the original, negative in the added part.
      const depth = {
        left: inX,
        right: box.width - 1 - inX,
        top: inY,
        bottom: box.height - 1 - inY,
      }
      let front = inside ? 1 : 0
      const tone = [0, 0, 0]
      for (const side of sides) {
        const d = depth[side]
        if (inside) front = Math.min(front, smooth(clamp((d + 1) / (FEATHER + 1), 0, 1)))
        if (d >= FEATHER) continue
        const k = side === 'left' || side === 'right' ? inY : inX
        const list = tones[side]
        const value = list[clamp(k, 0, list.length - 1)]
        const fade = d >= 0 ? 1 : 1 - smooth(clamp(-d / Math.min(TONE_REACH, gap[side]), 0, 1))
        for (let c = 0; c < 3; c++) tone[c] += value[c] * fade
      }
      if (front === 1) {
        original.data.copy(out, at, (inY * box.width + inX) * 3, (inY * box.width + inX) * 3 + 3)
        continue
      }
      for (let c = 0; c < 3; c++) {
        const back = clamp(data[at + c] + tone[c], 0, 255)
        const own = inside ? original.data[(inY * box.width + inX) * 3 + c] : 0
        if (inside) {
          seamError += Math.abs(own - back)
          seamCount++
        }
        out[at + c] = Math.round(own * front + back * (1 - front))
      }
    }
  return {
    image: { ...target, data: out },
    report: {
      move,
      colours,
      copy: findCopy(original, { ...target, data: out }, plan),
      seamError: seamCount ? seamError / seamCount : 0,
    },
  }
}