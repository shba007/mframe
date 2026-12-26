/**
 * Gets clean pixel art back from a screen recording of it: finds the loop, the pictures the
 * loop is made of, the border and the art grid, and removes the compression noise.
 * For recordings the user owns or keeps to themselves; see the README.
 */
import { spawnSync } from 'node:child_process'
import { FFMPEG } from '../lib/ffmpeg.mjs'
import { median } from './median.mjs'
import { makeSeamless } from './seamless.mjs'

export { median }

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

/** Reads a video as RGB frames. */
export function readRecording(file) {
  const probe = spawnSync('ffprobe', [
    ...'-v error -select_streams v:0 -show_entries stream=width,height,avg_frame_rate'.split(' '),
    '-of',
    'csv=p=0',
    file,
  ])
  const [width, height, rate] = String(probe.stdout).trim().split(',')
  if (probe.status !== 0 || !rate) throw new Error(`cannot read the recording ${file}`)
  const [a, b = 1] = rate.split('/').map(Number)
  const args = ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
  const { stdout, status } = spawnSync(FFMPEG, args, { maxBuffer: 2 ** 31 - 1 })
  if (status !== 0) throw new Error(`cannot read the recording ${file} (it may be too long)`)
  const size = width * height * 3
  const frames = Array.from({ length: Math.floor(stdout.length / size) }, (_, i) =>
    stdout.subarray(i * size, (i + 1) * size),
  )
  return { width: +width, height: +height, fps: a / b, frames }
}

function difference(a, b) {
  let sum = 0
  let n = 0
  for (let i = 0; i < a.length; i += 5, n++) sum += Math.abs(a[i] - b[i])
  return sum / n
}

/**
 * A recorder films an animation at its own uneven pace, so a picture shows up in one to four
 * frames. Returns the last frame of every picture, and their pace.
 */
export function findPictures({ frames, fps }) {
  const n = frames.length
  const steps = frames.map((f, i) => (i ? difference(frames[i - 1], f) : 0))
  const typical = steps.toSorted((a, b) => b - a)[Math.floor(n / 8)]
  const changes = steps.flatMap((d, i) => (d > typical * 0.3 ? [i] : []))
  // A much smaller change than those around it is a picture caught while it was being drawn.
  const whole = changes.filter((at, k) => {
    const around = [changes[k - 1], changes[k + 1]].filter(Boolean).map((i) => steps[i])
    return steps[at] > 0.55 * Math.min(...around)
  })
  if (whole.length < 6) throw new Error('nothing moves in this recording')
  // The last frame of each picture is the cleanest. The first picture often hangs: skip it.
  const last = whole.map((_, k) => (whole[k + 1] ?? n) - 1)
  const pace = (fps * (whole.length - 1)) / (whole.at(-1) - whole[0])
  return { whole, last, pace }
}

/** One frame for every picture of a single loop, and the pace they had. */
export function findLoop(recording) {
  const { frames, fps } = recording
  const { whole, last } = findPictures(recording)
  const tries = Math.min(4, whole.length >> 2)
  let best = { score: Infinity }
  for (let count = Math.ceil(whole.length / 3); count + tries <= whole.length; count++) {
    let score = 0
    for (let k = 0; k < tries; k++)
      score += difference(frames[last[k]], frames[last[k + count]]) / tries
    if (score < best.score) best = { count, score }
  }
  const { count, score } = best
  const usual = difference(frames[last[0]], frames[last[whole.length >> 1]])
  if (!count || score > usual * 0.75) throw new Error('the recording has no whole loop')
  let length = 0
  for (let k = 0; k < tries; k++) length += (whole[k + count] - whole[k]) / tries
  const seconds = Math.round((length / fps) * 10) / 10
  // A recorder skips pictures, so a round is as long as its time, not as its count of pictures.
  const rounds = whole.flatMap((from, k) => {
    const end = whole.findIndex((at) => at >= from + length - 0.5)
    return end < 0 ? [] : [{ used: last.slice(k, end), next: last[end], first: last[k] }]
  })
  // Any whole round will do, so take the one that is best followed by its own start.
  const gap = ({ next, first }) => difference(frames[next], frames[first])
  const { used } = rounds.reduce((a, b) => (gap(b) < gap(a) ? b : a))
  return { used, seconds, fps: used.length / seconds }
}

/** Where the picture starts and ends along one axis, in parts of a recorded pixel. */
function findEdges(size, other, light) {
  const line = (i) => {
    const values = []
    for (let j = 0.1 * other; j < 0.9 * other; j++) values.push(light(i, Math.floor(j)))
    return values
  }
  const lines = Array.from({ length: size }, (_, i) => line(i))
  const flat = (values) => Math.max(...values) - Math.min(...values) < 14
  const find = (order) => {
    const back = lines[order(0)]
    if (!flat(back)) return 0
    const base = back[0]
    let k = 0
    while (k < size / 3 && lines[order(k)].every((v) => Math.abs(v - base) < 14)) k++
    if (!k || k >= size / 3) return 0
    // How much of the first line the picture covers.
    let [part, whole] = [0, 0]
    lines[order(k + 2)].forEach((v, j) => {
      if (Math.abs(v - base) < 30) return
      part += Math.abs(lines[order(k)][j] - base)
      whole += Math.abs(v - base)
    })
    return k + 1 - clamp(whole ? part / whole : 1, 0, 1)
  }
  return [find((k) => k), size - find((k) => size - 1 - k)]
}

/** How badly `cells` samples between two edges predict the recording along one axis. */
function misfit(cells, from, to, other, light) {
  const step = (to - from) / cells
  const values = new Float32Array(cells)
  let sum = 0
  let n = 0
  for (let j = Math.floor(other * 0.3); j < other * 0.97; j += 3) {
    for (let k = 0; k < cells; k++) {
      const at = clamp(from + (k + 0.5) * step - 0.5, 0, 1e9)
      const i = Math.floor(at)
      values[k] = light(i, j) * (1 - at + i) + light(i + 1, j) * (at - i)
    }
    for (let i = Math.ceil(from + 3 * step); i < to - 3 * step; i++) {
      const at = (i + 0.5 - from) / step - 0.5
      const k = Math.floor(at)
      sum += Math.abs(light(i, j) - values[k] * (1 - at + k) - values[k + 1] * (at - k))
      n++
    }
  }
  return sum / n
}

/** The border and the art grid of a still picture of the recording. */
export function findGrid({ width, height, data }) {
  const grey = Float32Array.from(
    { length: width * height },
    (_, i) => (data[i * 3] + data[i * 3 + 1] + data[i * 3 + 2]) / 3,
  )
  const across = (x, y) => grey[y * width + Math.min(x, width - 1)]
  const down = (y, x) => grey[Math.min(y, height - 1) * width + x]
  const [left, right] = findEdges(width, height, across)
  const [top, bottom] = findEdges(height, width, down)
  // Nudges both edges to where the grid fits best.
  const settle = (cells, from, to, other, light) => {
    let best = { from, to, error: Infinity }
    for (const reach of [0.5, 0.25, 0.1]) {
      const { from: f, to: t } = best
      for (let a = -2; a <= 2; a++)
        for (let b = -2; b <= 2; b++) {
          const [x, y] = [f + (a * reach) / 2, t + (b * reach) / 2]
          if (x < 0 || y > (light === across ? width : height)) continue
          const error = misfit(cells, x, y, other, light)
          if (error < best.error) best = { from: x, to: y, error }
        }
    }
    return best
  }
  // More cells always fit a little better, so the grid is where the error dips.
  const span = right - left
  const counts = []
  for (let c = Math.ceil(span / 8); c <= span * 0.95; c++) counts.push(c)
  const errors = counts.map((c) => misfit(c, left, right, height, across))
  const dips = errors.map((e, i) => {
    const near = [...errors.slice(Math.max(0, i - 8), i - 1), ...errors.slice(i + 2, i + 9)]
    return e / near.toSorted((a, b) => a - b)[near.length >> 1]
  })
  // Edges are only known roughly, so the best few are compared once they are settled.
  const order = dips.map((_, i) => i).toSorted((a, b) => dips[a] - dips[b])
  const best = order
    .slice(0, 6)
    .map((i) => ({ i, ...settle(counts[i], left, right, height, across) }))
    .map((s) => ({ ...s, dip: (s.error / errors[s.i]) * dips[s.i] }))
    .toSorted((a, b) => a.dip - b.dip)[0]
  const columns = counts[best.i]
  if (best.dip > 0.95) throw new Error('no pixel grid found; the picture may not be pixel art')
  const rows = Math.round(((bottom - top) * columns) / (best.to - best.from))
  // Art pixels are square, so only the place is left to find.
  const tall = (rows * (best.to - best.from)) / columns
  let y = { error: Infinity }
  for (let k = -8; k <= 8; k++) {
    const from = Math.max(0, (top + bottom - tall) / 2 + k / 16)
    const error = misfit(rows, from, from + tall, width, down)
    if (error < y.error) y = { from, to: from + tall, error }
  }
  return {
    columns,
    rows,
    box: [best.from, y.from, best.to, y.to],
    border: left > 0 || top > 0 || right < width || bottom < height,
    dip: best.dip,
  }
}

const cubic = (d) => {
  const t = Math.abs(d)
  if (t < 1) return 1.5 * t ** 3 - 2.5 * t * t + 1
  return t < 2 ? -0.5 * t ** 3 + 2.5 * t * t - 4 * t + 2 : 0
}

/**
 * Makes the function that turns a recorded frame into art pixels. It looks for the art that,
 * enlarged again, gives the recording, and never goes beyond the colours found around a cell.
 */
export function resampler({ width, height }, { columns: w, rows: h, box }) {
  const [left, top, right, bottom] = box
  const [sx, sy] = [(right - left) / w, (bottom - top) / h]
  const axis = (cells, from, step, size) =>
    Array.from({ length: cells }, (_, k) => {
      const at = from + (k + 0.5) * step - 0.5
      const i = Math.floor(at)
      return [-1, 0, 1, 2].map((p) => [clamp(i + p, 0, size - 1), cubic(at - i - p)])
    })
  const [xs, ys] = [axis(w, left, sx, width), axis(h, top, sy, height)]
  const back = (from, to, start, step, cells) => {
    const list = []
    for (let i = Math.ceil(from); i < Math.floor(to); i++) {
      const at = clamp((i + 0.5 - start) / step - 0.5, 0, cells - 1.001)
      list.push([i, Math.floor(at), at - Math.floor(at)])
    }
    return list
  }
  const [bx, by] = [back(left, right, left, sx, w), back(top, bottom, top, sy, h)]
  return (frame) => {
    const out = Buffer.allocUnsafe(w * h * 3)
    for (let c = 0; c < 3; c++) {
      const art = new Float32Array(w * h)
      const lo = new Float32Array(w * h).fill(255)
      const hi = new Float32Array(w * h)
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const k = y * w + x
          let sum = 0
          for (const [j, wy] of ys[y])
            for (const [i, wx] of xs[x]) {
              const v = frame[(j * width + i) * 3 + c]
              sum += v * wx * wy
              if (wx > 0 && wy > 0) {
                lo[k] = Math.min(lo[k], v)
                hi[k] = Math.max(hi[k], v)
              }
            }
          const room = (hi[k] - lo[k]) * 0.12
          lo[k] = Math.max(0, lo[k] - room)
          hi[k] = Math.min(255, hi[k] + room)
          art[k] = clamp(sum, lo[k], hi[k])
        }
      for (let round = 0; round < 4; round++) {
        const error = new Float32Array(w * h)
        const weight = new Float32Array(w * h)
        for (const [j, q, t] of by)
          for (const [i, p, s] of bx) {
            const k = q * w + p
            const [a, b, d, e] = [(1 - s) * (1 - t), s * (1 - t), (1 - s) * t, s * t]
            const now = art[k] * a + art[k + 1] * b + art[k + w] * d + art[k + w + 1] * e
            const off = frame[(j * width + i) * 3 + c] - now
            error[k] += a * off
            error[k + 1] += b * off
            error[k + w] += d * off
            error[k + w + 1] += e * off
            weight[k] += a
            weight[k + 1] += b
            weight[k + w] += d
            weight[k + w + 1] += e
          }
        for (let k = 0; k < w * h; k++)
          if (weight[k] > 0.05) art[k] = clamp(art[k] + error[k] / weight[k], lo[k], hi[k])
      }
      for (let k = 0; k < w * h; k++) out[k * 3 + c] = Math.round(art[k])
    }
    return out
  }
}

/** Compression makes still pixels flicker. Whatever stays near its usual colour gets it back. */
export function steady(frames, width, limit = 12) {
  const usual = median(frames)
  const count = usual.length / 3
  let still = 0
  const out = frames.map((frame) => {
    const off = new Uint8Array(count)
    for (let i = 0; i < count; i++)
      for (let c = 0; c < 3; c++)
        off[i] = Math.max(off[i], Math.abs(frame[i * 3 + c] - usual[i * 3 + c]))
    const clean = Buffer.from(usual)
    for (let i = 0; i < count; i++) {
      // A slightly wrong pixel all by itself is noise too.
      let lonely = off[i] < limit * 2.5
      if (lonely)
        for (const d of [-width - 1, -width, 1 - width, -1, 1, width - 1, width, width + 1])
          if (off[i + d] > limit) lonely = false
      if (off[i] > limit && !lonely) for (let c = 0; c < 3; c++) clean[i * 3 + c] = frame[i * 3 + c]
      else still += 1 / count / frames.length
    }
    return clean
  })
  return { frames: out, usual: Buffer.from(usual), still }
}

/**
 * The same for a picture in which nearly everything moves a little. Water changes softly, so
 * small changes shrink instead of vanishing, or they would leave outlines.
 */
export function calm(frames, limit = 3) {
  const usual = median(frames)
  let still = 0
  const out = frames.map((frame) =>
    Buffer.from(frame).map((v, i) => {
      const off = v - usual[i]
      if (!off) still += 1 / frame.length / frames.length
      const less = Math.max(0, Math.abs(off) - limit) / Math.max(1, Math.abs(off))
      return Math.abs(off) > limit * 4 ? v : Math.round(usual[i] + off * less * (4 / 3))
    }),
  )
  return { frames: out, usual: Buffer.from(usual), still }
}

function allPictures(recording, count) {
  const { last, pace } = findPictures(recording)
  const seconds = Math.round((count / pace) * 10) / 10
  return { used: last, seconds, fps: count / seconds }
}

/** The outermost cells of a bordered recording are partly border, so they copy the next ones. */
function mendRim(frame, w, h) {
  const copy = (to, from) => frame.copy(frame, to * 3, from * 3, from * 3 + 3)
  for (let x = 0; x < w; x++) {
    copy(x, w + x)
    copy((h - 1) * w + x, (h - 2) * w + x)
  }
  for (let y = 0; y < h; y++) {
    copy(y * w, y * w + 1)
    copy(y * w + w - 1, y * w + w - 2)
  }
}

/**
 * Everything together. Returns the art, one RGB buffer per picture of the loop.
 * @param seamless pictures of the loop to make, for a recording that holds no whole one
 */
export function restore(recording, seamless) {
  const loop = seamless ? allPictures(recording, seamless) : findLoop(recording)
  const pictures = loop.used.map((i) => recording.frames[i])
  const { width, height } = recording
  const grid = findGrid({ width, height, data: median(pictures) })
  const sample = resampler(recording, grid)
  const all = pictures.map((p) => {
    const frame = sample(p)
    if (grid.border) mendRim(frame, grid.columns, grid.rows)
    return frame
  })
  const art = seamless ? makeSeamless(all, grid.columns, grid.rows, seamless).frames : all
  const { frames, usual, still } = seamless ? calm(art) : steady(art, grid.columns)
  return { width: grid.columns, height: grid.rows, fps: loop.fps, frames, usual, loop, grid, still }
}