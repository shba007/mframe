/** Water, or light on wet stone: short rows slide sideways and catch the light. */
import { cellNoise } from '../random.mjs'
import { TAU } from '../motion.mjs'

/** @param settings layer, amount: sideways in art pixels, glints: 0 to 1, step, row */
export function shimmer(scene, settings) {
  const { width: w, height: h, art, palette, seed } = scene
  const { amount = 2, glints = 0.12, step = 0.08, row = 1, length = 7 } = settings
  const mask = scene.layer(settings.layer)
  const lighter = palette.shade(step)
  return (frame, t) => {
    for (let y = 0; y < h; y++) {
      const line = Math.floor(y / row)
      const own = cellNoise(line, 1, seed)
      const near = 0.4 + (0.6 * y) / h
      const slide = Math.sin(TAU * ((1 + Math.floor(own * 3)) * t + own))
      const dx = Math.round(amount * near * slide)
      for (let x = 0; x < w; x++) {
        const at = y * w + x
        if (!mask[at]) continue
        const from = y * w + Math.max(0, Math.min(w - 1, x - dx))
        const color = mask[from] ? art[from] : art[at]
        const cell = Math.floor((x + own * 50) / length)
        const phase = cellNoise(cell, line, seed + 2)
        const times = 1 + Math.floor(cellNoise(cell, line, seed + 3) * 3)
        frame[at] = Math.sin(TAU * (times * t + phase)) > 1 - glints * 2 ? lighter[color] : color
      }
    }
  }
}