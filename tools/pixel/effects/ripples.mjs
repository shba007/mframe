/** Rings where drops fall on still water: each grows, gets fainter and is gone. */
import { random } from '../random.mjs'
import { TAU } from '../motion.mjs'

/**
 * @param settings
 *   layer   the water, seen from the side: near its bottom rings are larger
 *   count   drops per loop
 *   size    widest radius of a near ring, in art pixels
 *   flat    height of a ring compared with its width (default 0.35)
 *   step    how much lighter and darker a ring is
 */
export function ripples(scene, settings) {
  const { width: w, height: h, palette, seed } = scene
  const { count = 30, size = 22, flat = 0.35, step = 0.07 } = settings
  const mask = scene.layer(settings.layer)
  const area = []
  mask.forEach((on, i) => on && area.push(i))
  const [up, down] = [palette.shade(step), palette.shade(-step)]
  const next = random(seed)
  const drops = Array.from({ length: area.length ? count : 0 }, () => {
    const at = area[Math.floor(next() * area.length)]
    const life = 0.16 + next() * 0.1
    // None is there when the loop starts over.
    return { x: at % w, y: Math.floor(at / w), life, start: next() * (0.99 - life) }
  })
  return (frame, t) => {
    for (const { x, y, life, start } of drops) {
      const age = ((t % 1) - start) / life
      if (age <= 0 || age >= 1) continue
      const r = 1 + size * (0.4 + (0.6 * y) / h) * age ** 0.7
      const steps = Math.ceil(TAU * r)
      for (const [ring, shade] of [
        [r, up],
        [r - 1.6, down],
        ...(age > 0.25 && r > 7 ? [[r * 0.5, up]] : []),
      ]) {
        if (ring < 1) continue
        for (let n = 0; n < steps; n++) {
          // An old ring has gaps.
          if (((n * 7919) % 97) / 97 < age * 0.8 - 0.1) continue
          const px = Math.round(x + ring * Math.cos((TAU * n) / steps))
          const py = Math.round(y + ring * flat * Math.sin((TAU * n) / steps))
          const i = py * w + px
          if (px >= 0 && py >= 0 && px < w && py < h && mask[i]) frame[i] = shade[scene.art[i]]
        }
      }
    }
  }
}