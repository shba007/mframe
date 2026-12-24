/**
 * Continues a moving tree beyond the edge of a clip. Small moving pieces of the tree itself
 * are laid side by side, each chosen to match its neighbours in every picture and the
 * painted guide in light and colour. So the added leaves have the real shapes and sway in
 * the same gusts.
 */
const PIECE = 20
const LAP = 6
const STEP = PIECE - LAP

/** Leaves are green to yellow; sky is not. */
export const isLeaf = (r, g, b) => g > b * 1.12 || r + g + b < 260

/** Mean colour of a square around every pixel, for one RGB picture. */
function soften({ width: w, height: h, data }, radius) {
  const pass = (src, dx, dy, n, m) => {
    const out = new Float32Array(src.length)
    for (let j = 0; j < m; j++)
      for (let c = 0; c < 3; c++) {
        let sum = 0
        const at = (i) => (Math.max(0, Math.min(n - 1, i)) * dx + j * dy) * 3 + c
        for (let i = -radius; i <= radius; i++) sum += src[at(i)]
        for (let i = 0; i < n; i++) {
          out[at(i)] = sum / (2 * radius + 1)
          sum += src[at(i + radius + 1)] - src[at(i - radius)]
        }
      }
    return out
  }
  return pass(pass(data, 1, w, w, h), w, 1, h, w)
}

/** The cheapest line through an overlap: for every row, where the new piece takes over. */
function seam(cost, along, across) {
  const best = Float32Array.from(cost)
  for (let j = 1; j < along; j++)
    for (let i = 0; i < across; i++) {
      let low = best[(j - 1) * across + i]
      if (i) low = Math.min(low, best[(j - 1) * across + i - 1])
      if (i < across - 1) low = Math.min(low, best[(j - 1) * across + i + 1])
      best[j * across + i] += low
    }
  const cut = new Int16Array(along)
  for (let j = along - 1; j >= 0; j--) {
    const [from, to] = j === along - 1 ? [0, across - 1] : [cut[j + 1] - 1, cut[j + 1] + 1]
    cut[j] = Math.max(0, from)
    for (let i = Math.max(0, from); i <= Math.min(across - 1, to); i++)
      if (best[j * across + i] < best[j * across + cut[j]]) cut[j] = i
  }
  return cut
}

/**
 * @param clip   { width, height, frames, usual } of the original
 * @param guide  { width, height, data } the painted whole picture, in art pixels
 * @param at     [x, y] of the clip in the whole picture
 * @param mask   1 where the added tree is, in the whole picture; right of the clip
 * @param source [left, top, right, bottom] in the clip where the tree has only leaves
 * @returns for every pixel of the mask, which clip pixel it shows, and its light
 */
export function growTree({ clip, guide, at, mask, source, samples = [4, 34, 47, 66] }) {
  const { width: w, height: h, frames, usual } = clip
  const { width: W, height: H } = guide
  const from = new Int32Array(W * H).fill(-1)
  const edge = at[0] + w
  // The original itself is the first neighbour, so the first pieces must match it.
  for (let y = 0; y < h; y++)
    for (let x = w - LAP; x < w; x++) from[(y + at[1]) * W + x + at[0]] = y * w + x
  const shots = samples.map((k) => frames[k % frames.length])
  const wanted = soften(guide, 7)
  const own = soften({ width: w, height: h, data: usual }, 7)
  const [left, top, right, bottom] = source
  let [x1, y0, y1] = [0, H, 0]
  mask.forEach((on, i) => {
    if (!on) return
    x1 = Math.max(x1, i % W)
    y0 = Math.min(y0, Math.floor(i / W))
    y1 = Math.max(y1, Math.floor(i / W))
  })
  const used = new Map()
  for (let X = edge - LAP; X <= x1; X += STEP)
    for (let Y = y0 - LAP; Y <= y1; Y += STEP) {
      const lap = []
      let inside = 0
      for (let j = 0; j < PIECE; j++)
        for (let i = 0; i < PIECE; i++) {
          const p = (Y + j) * W + X + i
          if (Y + j < 0 || Y + j >= H || X + i >= W) continue
          if (mask[p]) inside++
          if (from[p] >= 0) lap.push([j * w + i, from[p]])
        }
      if (!inside) continue
      const cx = Math.min(W - 1, X + (PIECE >> 1))
      const cy = Math.max(0, Math.min(H - 1, Y + (PIECE >> 1)))
      const want = [0, 1, 2].map((c) => wanted[(cy * W + cx) * 3 + c])
      const near = X < edge + STEP
      let best = { score: Infinity }
      for (let y = top; y <= bottom - PIECE; y += 2)
        for (let x = left; x <= right - PIECE; x += 2) {
          const base = y * w + x
          // Close to the clip the wind must be the same, so pieces come from the same height.
          let score = near ? Math.abs(y + at[1] - Y) * 0.5 : Math.abs(y + at[1] - Y) * 0.06
          const mid = (base + (PIECE >> 1) * w + (PIECE >> 1)) * 3
          for (let c = 0; c < 3; c++) score += Math.abs(own[mid + c] - want[c]) * 0.35
          for (const [px, py] of used.get(Y) ?? []) if (Math.hypot(px - x, py - y) < 24) score += 14
          if (score >= best.score) continue
          let error = 0
          let n = 0
          for (let k = 0; k < lap.length; k += 2)
            for (const shot of shots) {
              const [p, q] = [(base + lap[k][0]) * 3, lap[k][1] * 3]
              error += Math.abs(shot[p] - shot[q]) + Math.abs(shot[p + 1] - shot[q + 1])
              n += 2
            }
          if (n) score += (error / n) * (near ? 1.6 : 1)
          if (score < best.score) best = { score, x, y }
        }
      for (const row of [Y - STEP, Y, Y + STEP])
        used.set(row, [...(used.get(row) ?? []).slice(-6), [best.x, best.y]])
      // Joins the piece where it differs least from what is there.
      const base = best.y * w + best.x
      const cost = (i, j) => {
        const p = (Y + j) * W + X + i
        if (Y + j < 0 || Y + j >= H || X + i >= W || from[p] < 0) return 0
        let sum = 0
        for (const shot of shots)
          for (let c = 0; c < 3; c++)
            sum += Math.abs(shot[(base + j * w + i) * 3 + c] - shot[from[p] * 3 + c])
        return sum
      }
      const grid = (f) => Float32Array.from({ length: PIECE * LAP }, (_, k) => f(k))
      const side = seam(
        grid((k) => cost(k % LAP, Math.floor(k / LAP))),
        PIECE,
        LAP,
      )
      const above = seam(
        grid((k) => cost(Math.floor(k / LAP), k % LAP)),
        PIECE,
        LAP,
      )
      for (let j = 0; j < PIECE; j++)
        for (let i = 0; i < PIECE; i++) {
          const [x, y] = [X + i, Y + j]
          if (x < edge || x >= W || y < 0 || y >= H) continue
          const p = y * W + x
          if (from[p] >= 0 && (i < side[j] || j < above[i])) continue
          from[p] = base + j * w + i
        }
    }
  // The light comes from the painting, in soft steps.
  const light = new Float32Array(W * H)
  for (let p = 0; p < W * H; p++) {
    if (!mask[p] || from[p] < 0) continue
    const q = from[p] * 3
    const have = own[q] + own[q + 1] + own[q + 2]
    const want = wanted[p * 3] + wanted[p * 3 + 1] + wanted[p * 3 + 2]
    const reach = Math.min(1, ((p % W) - edge) / 40)
    light[p] = 1 + (Math.max(0.6, Math.min(1.25, want / have)) - 1) * reach
  }
  return { from, light }
}

/** How far the leaves in a box lean in every picture, in whole pixels from their middle. */
export function measureSway({ width: w, frames }, [left, top, right, bottom], reach = 9) {
  const still = frames.length >> 2
  const found = frames.map((frame) => {
    let best = { error: Infinity }
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -reach; dx <= reach; dx++) {
        let error = 0
        for (let y = top; y < bottom; y += 2)
          for (let x = left + reach; x < right - reach; x += 2)
            error += Math.abs(
              frame[((y + dy) * w + x + dx) * 3 + 1] - frames[still][(y * w + x) * 3 + 1],
            )
        if (error < best.error) best = { error, dx, dy }
      }
    return best
  })
  const middle = (key) => found.map((f) => f[key]).toSorted((a, b) => a - b)[found.length >> 1]
  const [mx, my] = [middle('dx'), middle('dy')]
  return found.map(({ dx, dy }) => [dx - mx, dy - my])
}