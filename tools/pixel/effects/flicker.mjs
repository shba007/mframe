/** Lamps and lit windows whose light is never quite still. */
import { cellNoise } from '../random.mjs'

/** @param settings layer, step: how much lighter or darker, changes: per loop, calm: 0 to 1 */
export function flicker(scene, settings) {
  const { palette, seed } = scene
  const { step = 0.05, changes = 24, calm = 0.55 } = settings
  const mask = scene.layer(settings.layer)
  const up = palette.shade(step)
  const down = palette.shade(-step)
  return (frame, t) => {
    const at = Math.floor(((t % 1) + 1e-9) * changes)
    if (scene.rest && !at) return
    const n = cellNoise(at, 0, seed)
    if (n < calm) return
    const to = n < (1 + calm) / 2 ? down : up
    for (let i = 0; i < frame.length; i++) if (mask[i]) frame[i] = to[frame[i]]
  }
}