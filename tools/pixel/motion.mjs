/**
 * Motion that repeats exactly. `t` runs from 0 to 1 over the loop, and everything here only
 * uses whole numbers of waves per loop, so the frame after the last one is the first one.
 */
import { cellNoise } from './random.mjs'

export const TAU = Math.PI * 2
const wave = (phase) => Math.sin(TAU * phase)

/**
 * Wind that crosses the picture as soft gusts, from -1 (lull) to 1 (gust). All effects
 * share it, so one gust bends the grass, then the tree.
 */
export function makeWind({ gusts = 2, length = 260, slant = 0.35 } = {}) {
  return (x, y, t) => {
    const along = (x - y * slant) / length
    const gust = 0.62 * wave(gusts * t - along) + 0.38 * wave((gusts + 1) * t - along * 1.9 + 0.3)
    const strength = 0.7 + 0.3 * wave(t - along * 0.4 + 0.15)
    return gust * strength
  }
}

/**
 * Splits the picture into uneven clumps, so that leaves and blades move together. Returns
 * the clump of every pixel, and where each clump is.
 */
export function clumps(width, height, [cw, ch], seed) {
  const of = new Int32Array(width * height)
  const list = []
  const ids = new Map()
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const [gx, gy] = [Math.floor(x / cw), Math.floor(y / ch)]
      let best = Infinity
      let key = ''
      let center = [0, 0]
      for (let j = gy - 1; j <= gy + 1; j++)
        for (let i = gx - 1; i <= gx + 1; i++) {
          const cx = (i + cellNoise(i, j, seed)) * cw
          const cy = (j + cellNoise(i, j, seed + 1)) * ch
          const d = ((x - cx) / cw) ** 2 + ((y - cy) / ch) ** 2
          if (d < best) [best, key, center] = [d, `${i},${j}`, [cx, cy]]
        }
      let id = ids.get(key)
      if (id === undefined) {
        ids.set(key, (id = list.length))
        list.push({ x: center[0], y: center[1], own: cellNoise(id, 7, seed) })
      }
      of[y * width + x] = id
    }
  return { of, list }
}