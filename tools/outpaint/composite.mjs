/**
 * Joins the model's picture and the original. The model redraws everything and can shift
 * it by a few pixels, so its picture is lined up with the original, its colours are fitted
 * to it, and the original's own pixels are put back on top.
 */
export const FEATHER = 24
// How far from the seam the last bit of tone difference is faded out.
const TONE_REACH = 420
// The model also moves things by a few pixels here and there. This is looked for in
// stretches along the seam: how far, how deep into the original, and how often.
const NUDGE = 10
const NUDGE_DEPTH = 48
const NUDGE_STEP = 32
// How long a stretch of the seam is judged at once.
const SEAM_STRETCH = 108
// Share of a picture's own variety that a difference may have before it counts.
const VARIED = 0.5
// The model draws softer than a photo. Its fine detail is made at most this much stronger.
const MOST_DETAIL = 2.6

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
function alignTo(original, painted, box) {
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

/** Reads a colour between pixels from the 4×4 around it, which keeps edges sharp (Catmull-Rom). */
function sample({ width, height, data }, u, v, out, to) {
  const px = clamp(u, 0, width - 1)
  const py = clamp(v, 0, height - 1)
  const [x0, y0] = [Math.floor(px), Math.floor(py)]
  const [fx, fy] = [px - x0, py - y0]
  if (fx === 0 && fy === 0) {
    const i = (y0 * width + x0) * 3
    for (let c = 0; c < 3; c++) out[to + c] = data[i + c]
    return
  }
  let [r, g, b] = [0, 0, 0]
  for (let j = -1; j <= 2; j++) {
    const wy = cubic(j - fy)
    const row = clamp(y0 + j, 0, height - 1) * width
    for (let i = -1; i <= 2; i++) {
      const w = wy * cubic(i - fx)
      const at = (row + clamp(x0 + i, 0, width - 1)) * 3
      r += data[at] * w
      g += data[at + 1] * w
      b += data[at + 2] * w
    }
  }
  out[to] = clamp(Math.round(r), 0, 255)
  out[to + 1] = clamp(Math.round(g), 0, 255)
  out[to + 2] = clamp(Math.round(b), 0, 255)
}

function cubic(t) {
  const d = Math.abs(t)
  if (d >= 2) return 0
  return d < 1 ? (1.5 * d - 2.5) * d * d + 1 : ((-0.5 * d + 2.5) * d - 4) * d + 2
}

/** The brightness of a part of a picture, split into fine detail, middling detail and the rest. */
function layersOf({ width, height, data }, area = { x: 0, y: 0, width, height }) {
  const { width: w, height: h } = area
  const grey = new Float32Array(w * h)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      grey[y * w + x] = luma(data, ((y + area.y) * width + x + area.x) * 3)
  const near = blur(grey, w, h, 1)
  const wide = blur(near, w, h, 2)
  return { w, h, fine: grey.map((v, i) => v - near[i]), middling: near.map((v, i) => v - wide[i]) }
}

/** The mean of the pixels up to `r` away, in both directions. */
function blur(from, w, h, r) {
  const pass = (src, count, length, step, next) => {
    const out = new Float32Array(src.length)
    for (let line = 0; line < count; line++) {
      const start = line * next
      for (let k = 0; k < length; k++) {
        let sum = 0
        for (let d = -r; d <= r; d++) sum += src[start + clamp(k + d, 0, length - 1) * step]
        out[start + k * step] = sum / (2 * r + 1)
      }
    }
    return out
  }
  return pass(pass(from, h, w, 1, w), w, h, w, 1)
}

/**
 * How much detail the original has beside a seam, compared with the model's copy of that very
 * part: 2 means that the copy has half. Both show the same things, so the content does not matter.
 */
function lostDetail(original, placed, box, side) {
  const upright = side === 'left' || side === 'right'
  const deep = Math.min(NUDGE_DEPTH * 2, upright ? box.width : box.height)
  const area = {
    x: side === 'right' ? box.width - deep : 0,
    y: side === 'bottom' ? box.height - deep : 0,
    width: upright ? deep : box.width,
    height: upright ? box.height : deep,
  }
  const own = layersOf(original, area)
  const copy = layersOf(placed, { ...area, x: area.x + box.x, y: area.y + box.y })
  const size = (list) => list.reduce((t, v) => t + Math.abs(v), 0) / list.length
  // Half a step more on both sides, so that a plain sky does not gain noise.
  const share = (key) => clamp((size(own[key]) + 0.5) / (size(copy[key]) + 0.5), 1, MOST_DETAIL)
  return { fine: share('fine'), middling: share('middling') }
}

/**
 * Gives the added part the sharpness that the original has beside it. All of it at the seam and
 * less further out, where nothing sharp is close by to compare it with.
 */
function restoreDetail(placed, plan, details) {
  const { width, height, data } = placed
  const { box } = plan
  const { fine, middling } = layersOf(placed)
  for (const [side, gap] of Object.entries(gaps(plan))) {
    const upright = side === 'left' || side === 'right'
    const deep = Math.min(NUDGE_DEPTH, upright ? box.width : box.height)
    const gain = details[side]
    for (let d = -gap; d < deep; d++) {
      const ease = 1 - 0.35 * smooth(clamp(-d / TONE_REACH, 0, 1))
      for (let k = 0; k < (upright ? height : width); k++) {
        const [x, y] = fromSeam(box, side, d, upright ? k - box.y : k - box.x)
        const at = (y + box.y) * width + x + box.x
        const more = fine[at] * (gain.fine - 1) + middling[at] * (gain.middling - 1)
        const change = clamp(more * ease, -40, 40)
        for (let c = 0; c < 3; c++)
          data[at * 3 + c] = clamp(Math.round(data[at * 3 + c] + change), 0, 255)
      }
    }
  }
}

/** The sides of the original where something is added, with the size of that part. */
function gaps({ box, target }) {
  const gap = {
    left: box.x,
    right: target.width - box.x - box.width,
    top: box.y,
    bottom: target.height - box.y - box.height,
  }
  return Object.fromEntries(Object.entries(gap).filter(([, size]) => size > 0))
}

/** The place in the original at `d` pixels from a seam and `k` pixels along it. */
function fromSeam(box, side, d, k) {
  if (side === 'left') return [d, k]
  if (side === 'right') return [box.width - 1 - d, k]
  return side === 'top' ? [k, d] : [k, box.height - 1 - d]
}

const seamLength = (box, side) => (side === 'left' || side === 'right' ? box.height : box.width)

/**
 * The shifts that are still left along one seam once the whole picture is lined up. One
 * shift for the whole picture cannot undo them, and they would show as doubled or broken lines.
 */
export function findNudges(original, placed, box, side) {
  const length = seamLength(box, side)
  const across = side === 'left' || side === 'right' ? box.width : box.height
  const depth = Math.min(NUDGE_DEPTH, across)
  const found = []
  for (let at = 0; at < length + NUDGE_STEP; at += NUDGE_STEP) {
    const spots = []
    for (let k = Math.max(0, at - 64); k < Math.min(length, at + 64); k += 2)
      for (let d = 0; d < depth; d += 2) {
        const [x, y] = fromSeam(box, side, d, k)
        spots.push(x + box.x, y + box.y, luma(original.data, (y * box.width + x) * 3))
      }
    // How different the two are at a shift, leaving out a difference in brightness.
    const cost = (dx, dy) => {
      const off = []
      let mean = 0
      for (let i = 0; i < spots.length; i += 3) {
        const x = clamp(spots[i] + dx, 0, placed.width - 1)
        const y = clamp(spots[i + 1] + dy, 0, placed.height - 1)
        const v = luma(placed.data, (y * placed.width + x) * 3) - spots[i + 2]
        off.push(v)
        mean += v
      }
      mean /= off.length
      return off.reduce((t, v) => t + Math.abs(v - mean), 0) / off.length
    }
    let best = { dx: 0, dy: 0, cost: spots.length ? cost(0, 0) : 0 }
    // Staying put wins unless moving is clearly better, as in a sky or among leaves.
    const enough = best.cost * 0.9 - 0.3
    for (let dy = -NUDGE; dy <= NUDGE; dy++)
      for (let dx = -NUDGE; dx <= NUDGE; dx++) {
        if (enough <= 0) continue
        const c = cost(dx, dy)
        if (c < enough && c < best.cost) best = { dx, dy, cost: c }
      }
    found.push(best)
  }
  // A single stretch that disagrees with both neighbours is chance; the rest runs smoothly.
  const middle = (i, key) =>
    [found[Math.max(0, i - 1)], found[i], found[Math.min(found.length - 1, i + 1)]]
      .map((n) => n[key])
      .toSorted((a, b) => a - b)[1]
  return found.map((_, i) => ({ dx: middle(i, 'dx'), dy: middle(i, 'dy') }))
}

/**
 * Moves the painted picture into place. Away from the seam the move fades out, so the outer
 * edge stays put. `nudges` are the small shifts along each seam.
 */
function warp(painted, plan, move, nudges = {}) {
  const { target, box, margin } = plan
  const out = Buffer.allocUnsafe(target.width * target.height * 3)
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  const outside = (v, from, size, total) => {
    if (v < from) return (from - v) / Math.max(1, from)
    const end = from + size - 1
    return v > end ? (v - end) / Math.max(1, total - 1 - end) : 0
  }
  const sides = Object.entries(gaps(plan)).filter(([side]) => nudges[side])
  const nudge = (x, y) => {
    let [dx, dy] = [0, 0]
    const [inX, inY] = [x - box.x, y - box.y]
    for (const [side, gap] of sides) {
      const upright = side === 'left' || side === 'right'
      const inside =
        { left: inX, right: box.width - 1 - inX, top: inY, bottom: box.height - 1 - inY }[side] ?? 0
      // Only the strip that is blended and the part outside it are seen.
      if (inside >= NUDGE_DEPTH) continue
      const fade = 1 - smooth(clamp(-inside / Math.min(TONE_REACH, gap), 0, 1))
      const at = clamp(upright ? y - box.y : x - box.x, 0, seamLength(box, side) - 1) / NUDGE_STEP
      const [a, b] = [nudges[side][Math.floor(at)], nudges[side][Math.floor(at) + 1]]
      const t = at % 1
      dx += (a.dx * (1 - t) + b.dx * t) * fade
      dy += (a.dy * (1 - t) + b.dy * t) * fade
    }
    return [dx, dy]
  }
  for (let y = 0; y < target.height; y++)
    for (let x = 0; x < target.width; x++) {
      const away = Math.max(
        outside(x, box.x, box.width, target.width),
        outside(y, box.y, box.height, target.height),
      )
      const keep = 1 - smooth(clamp(away, 0, 1))
      const [dx, dy] = nudge(x, y)
      const u = x + dx + ((x - cx) * (move.scale - 1) + move.dx) * keep + margin.x
      const v = y + dy + ((y - cy) * (move.scale - 1) + move.dy) * keep + margin.y
      sample(painted, u, v, out, (y * target.width + x) * 3)
    }
  return { ...target, data: out }
}

/**
 * The colour change that turns the model's copy of the original into the original, as one
 * row of [r, g, b, constant] per channel. Channels are mixed because the model often makes
 * colours greyer, which no brightness change can undo.
 */
function fitColours(original, placed, box) {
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
  const length = seamLength(box, side)
  const depth = 16
  const raw = Array.from({ length }, (_, k) => {
    const sum = [0, 0, 0]
    for (let d = 0; d < depth; d++) {
      const [x, y] = fromSeam(box, side, d, k)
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

/**
 * What the eye would notice along the seams, in steps of brightness (0-255).
 *
 * `ghost`: shapes that differ where the original and the added part are blended. Compared
 * softly, because leaves or waves that differ by a pixel or two blend without a trace.
 * `cut`: a line along the seam, as how much more the picture jumps there than close by.
 * A difference as large as the picture's own variety counts, not one of a fixed size: it hides
 * among spruces and shows in a plain sky.
 * `soft`: how much of the fine detail is missing in the added part's version of the same strip,
 * as a share: a sharp picture that turns blurry shows a line even where all shapes meet.
 * All are the worst stretch of `SEAM_STRETCH` pixels, so a short break is not averaged away.
 */
export function findSeam(original, blended, image, plan) {
  const { box, target } = plan
  let ghost = 0
  let cut = 0
  let softest = 0
  for (const [side, gap] of Object.entries(gaps(plan))) {
    const length = seamLength(box, side)
    const across = side === 'left' || side === 'right' ? box.width : box.height
    const soft = 9
    const cells = Math.floor(length / soft)
    const deep = Math.min(FEATHER, across)
    const off = new Float32Array(cells)
    // How much the original itself varies there: what any two unrelated places differ by.
    const varied = new Float32Array(cells)
    const rowOf = new Float32Array(cells * 3)
    let rows = 0
    for (let from = 0; from + soft <= deep; from += 5, rows++) {
      for (let cell = 0; cell < cells; cell++) {
        const sum = [0, 0, 0]
        const plain = [0, 0, 0]
        for (let d = from; d < from + soft; d++)
          for (let k = cell * soft; k < (cell + 1) * soft; k++) {
            const [x, y] = fromSeam(box, side, d, k)
            const i = (y * box.width + x) * 3
            const j = ((y + box.y) * target.width + x + box.x) * 3
            for (let c = 0; c < 3; c++) {
              sum[c] += original.data[i + c] - blended[j + c]
              plain[c] += original.data[i + c]
            }
          }
        off[cell] += sum.reduce((t, v) => t + Math.abs(v), 0) / (3 * soft * soft)
        for (let c = 0; c < 3; c++) rowOf[cell * 3 + c] = plain[c] / (soft * soft)
      }
      for (let cell = 0; cell < cells; cell++)
        for (const other of [cell - 6, cell - 4, cell + 4, cell + 6]) {
          const at = other < 0 || other >= cells ? 2 * cell - other : other
          for (let c = 0; c < 3; c++)
            varied[cell] +=
              Math.abs(rowOf[cell * 3 + c] - (rowOf[at * 3 + c] ?? rowOf[cell * 3 + c])) / 12
        }
    }
    for (let cell = 0; cell < cells; cell++) {
      off[cell] /= Math.max(1, rows)
      varied[cell] /= Math.max(1, rows)
    }
    const upright = side === 'left' || side === 'right'
    const strip = {
      x: side === 'right' ? box.width - deep : 0,
      y: side === 'bottom' ? box.height - deep : 0,
      width: upright ? deep : box.width,
      height: upright ? box.height : deep,
    }
    const inPicture = { ...strip, x: strip.x + box.x, y: strip.y + box.y }
    const [sharp, copied] = [
      layersOf(original, strip),
      layersOf({ ...target, data: blended }, inPicture),
    ].map(({ w, h, fine }) => {
      const sums = new Float32Array(cells)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const cell = Math.floor((upright ? y : x) / soft)
          if (cell < cells) sums[cell] += Math.abs(fine[y * w + x]) / (deep * soft)
        }
      return sums
    })
    const steps = []
    for (let d = -Math.min(20, gap - 1); d < Math.min(20, across - 1); d++) {
      const step = new Float32Array(cells)
      for (let k = 0; k < cells * soft; k++) {
        const [x, y] = fromSeam(box, side, d, k)
        const [u, v] = fromSeam(box, side, d - 1, k)
        const i = ((y + box.y) * target.width + x + box.x) * 3
        const j = ((v + box.y) * target.width + u + box.x) * 3
        for (let c = 0; c < 3; c++)
          step[Math.floor(k / soft)] += Math.abs(image.data[i + c] - image.data[j + c]) / (3 * soft)
      }
      steps.push({ step, near: Math.abs(d) <= 1 })
    }
    const span = Math.min(cells, Math.round(SEAM_STRETCH / soft))
    const mean = (list, at) => list.subarray(at, at + span).reduce((t, v) => t + v, 0) / span
    for (let at = 0; at + span <= cells; at++) {
      ghost = Math.max(ghost, mean(off, at) - mean(varied, at) * VARIED)
      // One step more on both sides: in a plain sky there is no detail to miss.
      softest = Math.max(softest, 1 - (mean(copied, at) + 1) / (mean(sharp, at) + 1))
      const jumps = (near) => steps.filter((s) => s.near === near).map((s) => mean(s.step, at))
      const usual = Math.max(0, ...jumps(false))
      cut = Math.max(cut, Math.max(0, ...jumps(true)) - usual)
    }
  }
  return { ghost, cut, soft: softest }
}

/** Returns the finished picture, plus what `verify` needs to judge it. */
export function compose(original, painted, plan) {
  const { box, target, margin } = plan
  const onCanvas = { ...box, x: box.x + margin.x, y: box.y + margin.y }
  const move = alignTo(original, painted, onCanvas)
  const sides = Object.keys(gaps(plan))
  const first = warp(painted, plan, move)
  const nudges = Object.fromEntries(sides.map((s) => [s, findNudges(original, first, box, s)]))
  const moved = Object.values(nudges).some((list) => list.some(({ dx, dy }) => dx || dy))
  const placed = moved ? warp(painted, plan, move, nudges) : first
  const colours = fitColours(original, placed, box)
  const { data } = placed
  for (let i = 0; i < data.length; i += 3) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
    for (let c = 0; c < 3; c++) {
      const m = colours[c]
      data[i + c] = clamp(Math.round(m[0] * r + m[1] * g + m[2] * b + m[3]), 0, 255)
    }
  }
  const detail = Object.fromEntries(sides.map((s) => [s, lostDetail(original, placed, box, s)]))
  restoreDetail(placed, plan, detail)
  const gap = gaps(plan)
  const tones = Object.fromEntries(sides.map((s) => [s, seamTone(original, placed, box, s)]))
  const out = Buffer.from(data)
  // The added part's own version of the blended strip, for the check.
  const blended = Buffer.from(data)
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
        blended[at + c] = Math.round(back)
        out[at + c] = Math.round(own * front + back * (1 - front))
      }
    }
  return {
    image: { ...target, data: out },
    report: {
      move,
      colours,
      detail,
      copy: findCopy(original, { ...target, data: out }, plan),
      seam: findSeam(original, blended, { ...target, data: out }, plan),
    },
  }
}