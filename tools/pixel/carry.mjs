/**
 * Leaves that blow through a clip should not appear or vanish at its edge when the picture
 * goes on there. This follows every leaf that crosses an edge and draws it on the other
 * side, on the same path and in the same gusts. All paths fit the loop.
 */

/** Small things that differ from the still picture, one list per picture. */
export function findLeaves({ width: w, height: h, frames, usual }, zone) {
  return frames.map((frame) => {
    const state = new Uint8Array(w * h)
    const differs = (i) => {
      let off = 0
      for (let c = 0; c < 3; c++) off = Math.max(off, Math.abs(frame[i * 3 + c] - usual[i * 3 + c]))
      return off > 26
    }
    for (let i = 0; i < w * h; i++) if (zone[i] && differs(i)) state[i] = 1
    const leaves = []
    for (let start = 0; start < w * h; start++) {
      if (state[start] !== 1) continue
      const cells = [start]
      state[start] = 2
      for (let k = 0; k < cells.length; k++) {
        const x = cells[k] % w
        for (let j = -w; j <= w; j += w)
          for (let i = -1; i <= 1; i++) {
            const p = cells[k] + j + i
            if (x + i < 0 || x + i >= w || state[p] !== 1) continue
            state[p] = 2
            cells.push(p)
          }
      }
      if (cells.length < 2 || cells.length > 220) continue
      const xs = cells.map((p) => p % w)
      const ys = cells.map((p) => Math.floor(p / w))
      const [x0, x1] = [Math.min(...xs), Math.max(...xs)]
      const [y0, y1] = [Math.min(...ys), Math.max(...ys)]
      leaves.push({
        x: (x0 + x1) / 2,
        y: (y0 + y1) / 2,
        whole: x0 > 0 && x1 < w - 1 && y0 > 0 && y1 < h - 1,
        size: cells.length,
        cells: cells.map((p, k) => [xs[k], ys[k], ...frame.subarray(p * 3, p * 3 + 3)]),
      })
    }
    return leaves
  })
}

const median = (list) => list.toSorted((a, b) => a - b)[list.length >> 1]

/** How far a typical moving leaf gets from each picture to the next. */
export function measureGusts(leaves, count, reach) {
  const raw = leaves.map((list, k) => {
    const next = leaves[(k + 1) % count]
    const moves = list.flatMap((a) => {
      const b = next
        .filter((n) => Math.abs(n.y - a.y) < 2.5 && a.x - n.x > -1 && a.x - n.x < reach)
        .filter((n) => n.size > a.size * 0.6 && n.size < a.size * 1.6)
        .toSorted((p, q) => a.x - p.x - (a.x - q.x))
      return b.length === 1 && a.x - b[0].x > 0.4 ? [a.x - b[0].x] : []
    })
    return moves.length ? median(moves) : null
  })
  // Pictures with few leaves borrow from their neighbours.
  return raw.map((_, k) => {
    const near = [-2, -1, 0, 1, 2]
      .map((d) => raw[(k + d + count) % count])
      .filter((v) => v !== null)
    return near.length ? near.reduce((a, b) => a + b) / near.length : 1
  })
}

/** Joins the leaves of neighbouring pictures into paths. */
function follow(leaves, gusts, reach) {
  const count = leaves.length
  const paths = []
  const taken = leaves.map((list) => new Uint8Array(list.length))
  leaves.forEach((list, k) =>
    list.forEach((leaf, n) => {
      if (taken[k][n]) return
      const path = [{ ...leaf, k }]
      taken[k][n] = 1
      for (let t = k + 1; t < k + count; t++) {
        const last = path.at(-1)
        const before = path.at(-2)
        const pace = gusts[(t - 1) % count]
        const step = before ? [last.x - before.x, last.y - before.y] : [-pace, 0]
        let best = null
        leaves[t % count].forEach((b, m) => {
          if (taken[t % count][m] || b.size > last.size * 2.2 || b.size < last.size * 0.4) return
          const off = Math.hypot(b.x - last.x - step[0], (b.y - last.y - step[1]) * 2)
          if (b.x < last.x + 1 && off < reach && (!best || off < best.off)) best = { b, m, off }
        })
        if (!best) break
        taken[t % count][best.m] = 1
        path.push({ ...best.b, k: t })
      }
      if (path.length >= 3) paths.push(path)
    }),
  )
  return paths
}

/**
 * Finds the leaves that cross the edges of the clip.
 * @param zone   1 where leaves are looked for
 * @param reach  most pixels a leaf moves between two pictures
 * @param climb  most a path rises or falls outside the clip, in pixels
 * @param margin how close to an edge a path must start or end to count as crossing it
 */
export function findCrossings(clip, zone, { reach, climb = 4, margin = 14, edges }) {
  const { width: w, height: h, frames } = clip
  const count = frames.length
  const leaves = findLeaves(clip, zone)
  const gusts = measureGusts(leaves, count, reach)
  const total = gusts.reduce((a, b) => a + b)
  /** Distance blown since the start of the loop, for any picture number. */
  const blown = (k) => {
    const turn = Math.floor(k / count)
    let sum = turn * total
    for (let i = 0; i < k - turn * count; i++) sum += gusts[i]
    return sum
  }
  const crossings = []
  for (const path of follow(leaves, gusts, reach)) {
    const whole = path.filter((p) => p.whole)
    if (whole.length < 2) continue
    const [first, last] = [whole[0], whole.at(-1)]
    const gone = first.x - last.x
    const wind = blown(last.k) - blown(first.k)
    if (gone < 2 || wind <= 0) continue
    const pace = Math.max(0.25, Math.min(2.5, gone / wind))
    const rise = (last.y - first.y) / gone
    // Steep paths are specks that were mistaken for one leaf.
    if (Math.abs(rise) > 0.4) continue
    const shapes = whole.slice(0, 8)
    const add = (edge, at) =>
      crossings.push({ edge, x: at.x, y: at.y, k: at.k, pace, rise, climb, shapes })
    if (edges.includes('right') && first.x > w - margin) add('right', first)
    if (edges.includes('left') && last.x < margin) add('left', last)
    if (edges.includes('top') && Math.abs(rise) > 0.02) {
      if (rise < 0 ? last.y < 6 : false) add('top', last)
      if (rise > 0 && first.y < 6) add('top', first)
    }
  }
  return { crossings, blown, total, count, size: [w, h] }
}

/**
 * Draws the carried leaves of one picture.
 * @param plot (x, y, r, g, b) in clip pixels; only called outside the clip
 * @param room [left, top, right, bottom] of the whole picture, in clip pixels
 */
export function drawCarried({ crossings, blown, total, count, size }, t, room, plot) {
  const [w, h] = size
  for (const leaf of crossings) {
    const way = leaf.edge === 'right' || (leaf.edge === 'top' && leaf.rise > 0) ? 1 : -1
    // The same leaf, one, two, … loops earlier or later.
    const loop = total * leaf.pace
    const here = leaf.x - (blown(t) - blown(leaf.k)) * leaf.pace
    const reach = way > 0 ? room[2] - here : here - room[0]
    for (let n = Math.floor(-((leaf.k + 3) / count)) - 1; n * loop <= reach + 20; n++) {
      const x = here + way * n * loop
      // Only its path outside: before it came in, or after it went out.
      const away = (x - leaf.x) * way
      if (away < -12) continue
      const drop = (x - leaf.x) * leaf.rise
      const y = leaf.y - Math.max(-leaf.climb, Math.min(leaf.climb, drop))
      if (x < room[0] - 12 || x > room[2] + 12 || y < room[1] - 12 || y > room[3] + 12) continue
      // It turns over as it travels, and shows its crossing shape at the edge.
      const turn = Math.floor(Math.abs(away) / (4 + leaf.shapes[0].size / 6))
      const order = way > 0 ? leaf.shapes : leaf.shapes.toReversed()
      const shape = order[away < 3 ? 0 : turn % order.length]
      for (const [cx, cy, r, g, b] of shape.cells) {
        const [px, py] = [Math.round(cx - shape.x + x), Math.round(cy - shape.y + y)]
        if (px >= 0 && px < w && py >= 0 && py < h) continue
        plot(px, py, r, g, b)
      }
    }
  }
}