/** Rain or snow, in layers: the far one is fainter, smaller and slower. */
import { parseHex } from '../palette.mjs'
import { random } from '../random.mjs'
import { TAU } from '../motion.mjs'

/**
 * @param settings
 *   kind     rain or snow
 *   count    drops in the nearest layer
 *   slant    sideways movement for every pixel down
 *   color, strength  what the drops look like
 */
export function precipitation(scene, settings) {
  const { width: w, height: h, palette, seed } = scene
  const { kind = 'rain', count = 120, slant = 0.12, layers = 3, strength = 0.35 } = settings
  const rgb = parseHex(settings.color ?? '#cfd8e6')
  const next = random(seed)
  const rain = kind === 'rain'
  const drops = []
  for (let layer = 0; layer < layers; layer++) {
    const near = 1 - layer / layers
    const mix = palette.blend(rgb, strength * (0.45 + 0.55 * near))
    const length = rain ? Math.round(3 + 7 * near) : 1
    for (let i = 0; i < count * (1 + layer * 0.5); i++)
      drops.push({
        mix,
        length,
        x: next() * w,
        y: next(),
        // Whole trips per loop, so every drop is back where it began.
        trips: rain ? Math.round(6 + 6 * near + next() * 2) : 1 + Math.round(near * next()),
        swing: next(),
      })
  }
  return (frame, t) => {
    for (const d of drops) {
      const s = (t * d.trips + d.y) % 1
      const top = s * (h + 2 * d.length) - d.length
      const sway = rain ? 0 : 3 * Math.sin(TAU * (2 * s + d.swing))
      for (let i = 0; i < d.length; i++) {
        const y = Math.round(top) + i
        const x = ((Math.round(d.x + (top + i) * slant + sway) % w) + w) % w
        if (y >= 0 && y < h) frame[y * w + x] = d.mix[frame[y * w + x]]
      }
    }
  }
}