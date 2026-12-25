/**
 * Light that slowly wanders: aurora, mist, sun through leaves, blurred lamps. Soft patches get
 * a few palette steps lighter or darker, with ragged edges, and nothing changes its place.
 */
import { TAU } from '../motion.mjs'
import { cellNoise } from '../random.mjs'
import { loopNoise } from './noise.mjs'

/**
 * @param settings
 *   layer    where; with `fade` on the layer it gets weaker towards the edge
 *   patch    [width, height] of a patch in art pixels; tall ones look like aurora
 *   travel   [x, y] how far patches wander to and fro, in art pixels
 *   step     how much lighter or darker one step is
 *   levels   most steps up or down (1 to 3)
 *   share    how much of the area changes, from 0 to 1
 */
export function glow(scene, settings) {
  const { width: w, height: h, palette, seed } = scene
  const { patch = [60, 24], travel = [40, 6], step = 0.03, levels = 2, share = 0.6 } = settings
  const mask = scene.layer(settings.layer)
  const strength = scene.strength?.[settings.layer]
  const cells = []
  mask.forEach((on, i) => on && cells.push(i))
  // Fields that circle at different moments: together they flow, and they are back in time.
  const fields = [0, 1, 2].map((n) => ({
    at: loopNoise(Math.ceil(w / patch[0]) + 8, Math.ceil(h / patch[1]) + 8, seed + n),
    phase: n / 3 + 0.1,
    size: 1 + n * 0.35,
  }))
  const lightAt = (i, t) => {
    const [x, y] = [i % w, Math.floor(i / w)]
    let sum = 0
    for (const { at, phase, size } of fields) {
      const turn = TAU * (t + phase)
      const u = (x + travel[0] * Math.cos(turn)) / (patch[0] * size)
      sum += at(u, (y + travel[1] * Math.sin(turn)) / (patch[1] * size))
    }
    return sum / 3
  }
  const first = Float32Array.from(cells, (i) => lightAt(i, 0))
  const ragged = Float32Array.from(
    cells,
    (i) => (cellNoise((i % w) >> 1, Math.floor(i / w) >> 1, seed) - 0.5) * 0.5,
  )
  const shades = Array.from({ length: levels * 2 + 1 }, (_, n) =>
    n === levels ? null : palette.shade(step * (n - levels)),
  )
  const gain = 3 + 9 * share
  return (frame, t) => {
    for (let n = 0; n < cells.length; n++) {
      const i = cells[n]
      const change = (lightAt(i, t) - first[n]) * gain * (strength ? strength[i] : 1)
      if (Math.abs(change) < 0.25) continue
      const level = Math.max(-levels, Math.min(levels, Math.round(change + ragged[n])))
      if (level) frame[i] = shades[level + levels][frame[i]]
    }
  }
}