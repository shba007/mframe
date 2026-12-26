/**
 * Makes a loop of a recording that is too short to hold a whole one. Every pixel gets its own
 * moment to start over: the one at which it looks most like it did a loop ago, and which suits
 * its neighbours. So nothing jumps at once and nothing crisp fades. Only soft shadows, which
 * have no pixels of their own, blend from one round into the next.
 */
import { median } from './median.mjs'
import { softChange } from './smooth.mjs'

const same = (a, b, i) => {
  const [r, g, u] = [a[i] - b[i], a[i + 1] - b[i + 1], a[i + 2] - b[i + 2]]
  return r * r + g * g + u * u
}

/** Mean over a square around every cell. */
function blur(map, w, h, radius) {
  const pass = (src, dx, dy, n, m) => {
    const out = new Float32Array(src.length)
    for (let j = 0; j < m; j++) {
      const at = (i) => Math.max(0, Math.min(n - 1, i)) * dx + j * dy
      let sum = 0
      for (let i = -radius; i <= radius; i++) sum += src[at(i)]
      for (let i = 0; i < n; i++) {
        out[at(i)] = sum / (2 * radius + 1)
        sum += src[at(i + radius + 1)] - src[at(i - radius)]
      }
    }
    return out
  }
  return pass(pass(map, 1, w, w, h), w, 1, h, w)
}

/**
 * @param frames RGB pictures, all of the recording in order
 * @param count  how many pictures the loop gets; the spare ones are where it can start over
 * @returns { frames, start } the loop, and the picture at which every cell's own round starts
 */
export function makeSeamless(recorded, width, height, count, { rounds = 16, smooth = 4 } = {}) {
  const usual = median(recorded)
  const soft = recorded.map((frame) => softChange(frame, usual, width, height))
  const frames = recorded.map((frame, k) => Float32Array.from(frame, (v, i) => v - soft[k][i]))
  const size = width * height
  const spare = frames.length - count
  if (spare < 4) throw new Error('the recording is too short for a loop of this length')
  // What it costs a cell to start over at every possible moment.
  const costs = []
  for (let s = 1; s < spare; s++) {
    const cost = new Float32Array(size)
    for (let i = 0; i < size; i++)
      cost[i] =
        same(frames[s], frames[s + count], i * 3) +
        same(frames[s - 1], frames[s + count - 1], i * 3)
    costs.push(blur(cost, width, height, 2))
  }
  const wide = costs.map((cost) => blur(cost, width, height, 5))
  const start = new Uint16Array(size)
  for (let i = 0; i < size; i++)
    for (let s = 1; s < wide.length; s++) if (wide[s][i] < wide[start[i]][i]) start[i] = s
  // Which recorded picture a cell shows in picture k, for each start.
  const shown = costs.map((_, n) =>
    Array.from({ length: count }, (__, k) => n + 1 + ((((k - n - 1) % count) + count) % count)),
  )
  /** How much two starts differ at a cell: a border between them would show there. */
  const differ = (i, a, b) => {
    if (a === b) return 0
    let sum = 0
    for (let k = 0; k < count; k += 2) sum += same(frames[shown[a][k]], frames[shown[b][k]], i * 3)
    return (2 * sum) / count
  }
  for (let round = 0; round < rounds; round++) {
    let changed = 0
    for (let n = 0; n < size; n++) {
      const i = round % 2 ? size - 1 - n : n
      const x = i % width
      const near = []
      if (x) near.push(i - 1)
      if (x < width - 1) near.push(i + 1)
      if (i >= width) near.push(i - width)
      if (i < size - width) near.push(i + width)
      const own = start[i]
      const tries = new Set(near.map((j) => start[j]))
      tries.delete(own)
      if (!tries.size) continue
      const total = (s) => {
        let sum = costs[s][i]
        for (const j of near)
          if (start[j] !== s) sum += smooth * (differ(i, s, start[j]) + differ(j, s, start[j]))
        return sum
      }
      let best = total(own)
      for (const s of tries) {
        const cost = total(s)
        if (cost < best) {
          best = cost
          start[i] = s
        }
      }
      if (start[i] !== own) changed++
    }
    if (changed < size / 5000) break
  }
  const out = Array.from({ length: count }, (_, k) => {
    const picture = Buffer.allocUnsafe(size * 3)
    // The start of the loop takes over from the pictures that would have followed its end.
    const share = k < spare ? (k + 0.5) / spare : 1
    const [now, before] = [soft[k], soft[k + count] ?? soft[k]]
    for (let i = 0; i < size; i++) {
      const from = frames[shown[start[i]][k]]
      for (let c = 0; c < 3; c++) {
        const p = i * 3 + c
        const v = from[p] + now[p] * share + before[p] * (1 - share)
        picture[p] = Math.max(0, Math.min(255, Math.round(v)))
      }
    }
    return picture
  })
  return { frames: out, start }
}