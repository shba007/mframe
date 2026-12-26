/**
 * Whole trees that lean in the wind, row by row: the foot stands still, the tip goes furthest,
 * and every row moves by whole pixels. Each tree has its own rhythm, as if drawn one by one.
 */
import { TAU } from '../motion.mjs'
import { random } from '../random.mjs'

const clamp = (v) => Math.max(0, Math.min(1, v))

/**
 * @param settings
 *   layer    the part the trees are in; nothing outside it changes
 *   trees    [x, foot, top, half its width at the foot] of each tree, as fractions
 *   amount   how far a tip goes to each side, in art pixels
 *   times    how often the slowest tree goes to and fro in one loop
 */
export function lean(scene, { layer, trees, amount = 3, times = 2 }) {
  const { width: w, height: h, seed } = scene
  const mask = scene.layer(layer)
  const next = random(seed)
  const swings = trees.map(() => ({ often: times + Math.floor(next() * 2), from: next() }))
  const far = new Float32Array(w * h)
  const whose = new Uint8Array(w * h)
  trees.forEach(([x, foot, top, half], n) => {
    for (let y = 0; y < Math.min(h, Math.ceil(foot * h)); y++) {
      const up = (foot * h - y) / ((foot - top) * h)
      const wide = half * w * (1 - 0.8 * clamp(up)) + 2
      const push = amount * Math.min(1, up) ** 1.6
      // Above the tip, and beside the tree, the movement runs out within a few pixels.
      const over = Math.max(0, top * h - y)
      for (let i = 0; i < w; i++) {
        const beside = Math.max(0, Math.abs(i - x * w) - wide)
        const v = push * clamp(1 - Math.hypot(beside, over) / 7)
        if (v > far[y * w + i]) [far[y * w + i], whose[y * w + i]] = [v, n]
      }
    }
  })
  const cells = []
  for (let i = 0; i < far.length; i++) if (mask[i] && far[i] >= 0.25) cells.push(i)
  const bend = (t) =>
    swings.map(
      ({ often, from }) =>
        Math.sin(TAU * (often * t + from)) + 0.25 * Math.sin(TAU * ((often + 2) * t + 2 * from)),
    )
  // The loop begins with the still, so the trees move from how they stand in it.
  const start = bend(0)
  return (frame, t) => {
    const now = bend(t)
    const before = frame.slice()
    for (const at of cells) {
      const n = whose[at]
      const x = at % w
      const from = x - Math.round(far[at] * (now[n] - start[n]))
      frame[at] = before[at - x + Math.max(0, Math.min(w - 1, from))]
    }
  }
}