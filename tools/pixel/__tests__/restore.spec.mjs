import { describe, expect, it } from 'vite-plus/test'
import { random } from '../random.mjs'
import { findGrid, findLoop, median, resampler, restore, steady } from '../restore.mjs'

const W = 96
const H = 120

/** An art scene of random blocks with one leaf that crosses it once per loop. */
function scene(pictures) {
  const next = random(5)
  const back = Buffer.from(Array.from({ length: W * H * 3 }, () => 40 + Math.floor(next() * 180)))
  return Array.from({ length: pictures }, (_, k) => {
    const art = Buffer.from(back)
    const x = 2 + Math.floor((k * (W - 12)) / pictures)
    for (let j = 0; j < 24; j++) art.fill(250, ((40 + j) * W + x) * 3, ((40 + j) * W + x + 8) * 3)
    return art
  })
}

/** Films it like a screen recorder: enlarged by an odd amount, in a dark border, with noise. */
function film(art, scale, left, top, noise = 0, seed = 1) {
  const [width, height] = [Math.ceil(W * scale + left + 9), Math.ceil(H * scale + top + 7)]
  const next = random(seed)
  const data = Buffer.alloc(width * height * 3, 19)
  const at = (x, y, c) =>
    art[(Math.max(0, Math.min(H - 1, y)) * W + Math.max(0, Math.min(W - 1, x))) * 3 + c]
  const cover = (i, from, size) => Math.max(0, Math.min(i + 1, from + size) - Math.max(i, from))
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const part = cover(x, left, W * scale) * cover(y, top, H * scale)
      if (!part) continue
      const [u, v] = [(x + 0.5 - left) / scale - 0.5, (y + 0.5 - top) / scale - 0.5]
      const [i, j] = [Math.floor(u), Math.floor(v)]
      const [s, t] = [u - i, v - j]
      for (let c = 0; c < 3; c++) {
        const above = at(i, j, c) * (1 - s) + at(i + 1, j, c) * s
        const below = at(i, j + 1, c) * (1 - s) + at(i + 1, j + 1, c) * s
        const value = above * (1 - t) + below * t + (next() - 0.5) * noise
        data[(y * width + x) * 3 + c] = 19 * (1 - part) + Math.max(0, value) * part
      }
    }
  return { width, height, data }
}

const holds = [2, 3, 2, 3, 1, 3, 4, 2]
const recordingOf = (art, scale = 1.3) => {
  const shots = art.map((a) => film(a, scale, 6.4, 5.7))
  const frames = Array(7).fill(shots[0].data)
  for (let k = 1; k < art.length + 5; k++)
    for (let i = 0; i < holds[k % holds.length]; i++) frames.push(shots[k % art.length].data)
  return { width: shots[0].width, height: shots[0].height, fps: 30, frames }
}

describe('restoring a recording', () => {
  it('finds every picture of one loop once, however long each was held', () => {
    const art = scene(16)
    const recording = recordingOf(art)
    const { used, fps } = findLoop(recording)
    expect(used).toHaveLength(16)
    expect(new Set(used.map((i) => recording.frames[i])).size).toBe(16)
    expect(fps).toBeGreaterThan(10)
    expect(fps).toBeLessThan(15)
  })

  it('refuses a recording that stands still or stops before the loop is whole', () => {
    const art = scene(16)
    const still = recordingOf(art)
    expect(() => findLoop({ ...still, frames: Array(60).fill(still.frames[0]) })).toThrow('moves')
    const { frames } = still
    expect(() => findLoop({ ...still, frames: frames.slice(0, 30) })).toThrow('no whole loop')
  })

  it('finds the border and the size of the art pixels', () => {
    const { columns, rows, box, border } = findGrid(film(scene(1)[0], 1.3, 6.4, 5.7))
    expect([columns, rows, border]).toEqual([W, H, true])
    expect(Math.abs(box[0] - 6.4)).toBeLessThan(0.3)
    expect(Math.abs(box[1] - 5.7)).toBeLessThan(0.3)
  })

  it('gets the art pixels back', () => {
    const [art] = scene(1)
    const shot = film(art, 1.3, 6.4, 5.7)
    const box = [6.4, 5.7, 6.4 + W * 1.3, 5.7 + H * 1.3]
    const out = resampler(shot, { columns: W, rows: H, box })(shot.data)
    let off = 0
    for (let y = 2; y < H - 2; y++)
      for (let x = 6; x < (W - 2) * 3; x++)
        off += Math.abs(out[y * W * 3 + x] - art[y * W * 3 + x]) / ((H - 4) * (W - 4) * 3)
    // Neighbours differ by 60 on average here, far more than in any real picture.
    expect(off).toBeLessThan(14)
  })

  it('stills the flicker and keeps what moves', () => {
    const next = random(3)
    const frames = Array.from({ length: 9 }, (_, k) => {
      const f = Buffer.from(Array.from({ length: 300 }, () => 100 + Math.floor(next() * 7)))
      for (const i of [44, 45, 54, 55]) f.fill(220, (i + (k % 3)) * 3, (i + (k % 3)) * 3 + 3)
      return f
    })
    const { frames: out } = steady(frames, 10)
    const usual = median(frames)
    out.forEach((f, k) => {
      expect(f[0]).toBe(usual[0])
      expect(f[(44 + (k % 3)) * 3]).toBe(220)
    })
  })

  it('does it all from the frames alone', () => {
    const { width, height, frames } = restore(recordingOf(scene(12)))
    expect([width, height, frames.length]).toEqual([W, H, 12])
  })
})