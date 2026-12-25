/** Calm water, or light on wet stone: short rows slide sideways and catch the light. */
import { cellNoise } from '../random.mjs'
import { TAU } from '../motion.mjs'

/**
 * @param settings
 *   layer    the water
 *   amount   the furthest a row slides, in art pixels
 *   glints   how much of it catches the light at any moment (0 to 1)
 *   step     how much lighter a glint is
 *   length   length of a glint, in art pixels
 */
export function shimmer(scene, settings) {
  const { width: w, height: h, palette, seed } = scene
  const { amount = 2, glints = 0.12, step = 0.08, length = 7 } = settings
  const mask = scene.layer(settings.layer)
  const strength = scene.strength?.[settings.layer]
  const lighter = palette.shade(step)
  const rows = []
  for (let y = 0; y < h; y++) {
    const cells = []
    for (let x = 0; x < w; x++) if (mask[y * w + x]) cells.push(x)
    if (!cells.length) continue
    const own = cellNoise(y, 1, seed)
    rows.push({ y, own, cells, times: 1 + Math.floor(own * 3), near: 0.4 + (0.6 * y) / h })
  }
  // A glint lasts a moment, and none is lit when the loop starts over.
  const long = 0.05
  const chance = Math.min(1, glints / long / 4)
  const lit = (cell, y, t) => {
    for (let n = 0; n < 4; n++) {
      if (cellNoise(cell, y, seed + 10 + n) > chance) continue
      const start = ((n + cellNoise(cell, y, seed + 20 + n)) / 4) * (1 - long)
      if (t > start && t < start + long) return true
    }
    return false
  }
  return (frame, time) => {
    const t = time % 1
    const before = frame.slice()
    for (const { y, own, cells, times, near } of rows) {
      const slide = Math.sin(TAU * (times * t + own)) - Math.sin(TAU * own)
      let [last, on] = [NaN, false]
      for (const x of cells) {
        const at = y * w + x
        const force = strength ? strength[at] : 1
        const from =
          y * w + Math.max(0, Math.min(w - 1, x - Math.round(amount * near * slide * force)))
        const color = before[mask[from] ? from : at]
        const cell = Math.floor((x + own * 50) / length)
        if (cell !== last) [last, on] = [cell, lit(cell, y, t)]
        frame[at] = on && force > 0.3 ? lighter[color] : color
      }
    }
  }
}