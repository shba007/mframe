/** Smoke from a chimney: puffs that rise in a bending line, grow and break up. */
import { TAU } from '../motion.mjs'
import { parseHex } from '../palette.mjs'
import { cellNoise, random } from '../random.mjs'

/**
 * @param settings
 *   at        [x, y] of the chimney's mouth, as fractions
 *   rise      how high it goes, in art pixels
 *   drift     how far the wind takes it, in art pixels
 *   puffs     number of puffs in the air
 *   size      radius of a puff at the end
 *   color     "#rrggbb"
 *   strength  how much of that colour is mixed in where it is thickest (0 to 1)
 */
export function smoke(scene, settings) {
  const { width: w, height: h, palette, wind, seed } = scene
  const { rise = 60, drift = 30, puffs = 11, size = 7, strength = 0.45 } = settings
  const rgb = parseHex(settings.color)
  // Three steps from thick to thin, because pixels cannot fade.
  const mixes = [1, 0.66, 0.36].map((k) => palette.blend(rgb, strength * k))
  const next = random(seed)
  const all = Array.from({ length: puffs }, (_, i) => ({
    phase: (i + next() * 0.7) / puffs,
    side: next() - 0.5,
    big: 0.7 + next() * 0.6,
    own: Math.floor(next() * 1000),
  }))
  const [x0, y0] = [settings.at[0] * w, settings.at[1] * h]
  return (frame, t) => {
    const thick = new Float32Array(w * h)
    for (const p of all) {
      const s = (t + p.phase) % 1
      const lean = 1 + 0.3 * wind(x0, y0, t) * s
      const bend = Math.sin(TAU * (t - s * 1.4)) * 7 * s
      const cx = x0 + drift * s ** 1.6 * lean + bend + p.side * 9 * s
      const cy = y0 - rise * s ** 0.9 + p.side * 4 * s
      const r = (1.3 + (size - 1.3) * s ** 0.8) * p.big
      const dense = (1 - s) ** 0.8
      for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(h - 1, cy + r); y++)
        for (
          let x = Math.max(0, Math.floor(cx - r * 1.5));
          x <= Math.min(w - 1, cx + r * 1.5);
          x++
        ) {
          const d = Math.hypot((x - cx) / 1.5, y - cy) / r
          // The noise moves along with the puff, so its ragged edge does not crawl.
          const [nx, ny] = [Math.round(x - cx), Math.round(y - cy)]
          const rough =
            0.6 * cellNoise(nx >> 2, ny >> 1, p.own) + 0.4 * cellNoise(nx >> 1, ny, p.own + 1)
          const amount = (1 - d) * (0.5 + rough) * dense
          if (amount > 0) thick[y * w + x] += amount
        }
    }
    for (let i = 0; i < thick.length; i++) {
      const v = thick[i]
      if (v > 0.12) frame[i] = mixes[v > 0.6 ? 0 : v > 0.32 ? 1 : 2][frame[i]]
    }
  }
}