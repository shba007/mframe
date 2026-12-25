/**
 * Waves. The painted water is pulled to and fro in long waves, most in the middle of its layer
 * and not at all at its edge, so foam runs up a beach and back and nothing tears off.
 */
import { TAU } from '../motion.mjs'
import { loopNoise } from './noise.mjs'

/**
 * @param settings
 *   layer    the water. Give it a `fade`: that is how far from the edge the full movement is
 *   amount   [x, y] the furthest a place moves, in art pixels
 *   length   from one wave to the next, in art pixels
 *   towards  [x, y] where the waves go
 *   times    waves per loop (default 2)
 *   far      movement at the top of the layer, compared with the bottom (default 1)
 *   uneven   how crooked the waves are, in waves (default 0.35)
 */
export function swell(scene, settings) {
  const { width: w, height: h, seed } = scene
  const { amount = [3, 1], length = 70, times = 2, far = 1, uneven = 0.35 } = settings
  const towards = settings.towards ?? [0, 1]
  const reach = Math.hypot(...towards) || 1
  const mask = scene.layer(settings.layer)
  const strength = scene.strength?.[settings.layer]
  const cells = []
  mask.forEach((on, i) => on && cells.push(i))
  const top = Math.floor((cells[0] ?? 0) / w)
  const bottom = Math.floor((cells.at(-1) ?? 0) / w)
  const patch = length * 0.8
  const noise = loopNoise(Math.ceil(w / patch) + 2, Math.ceil(h / patch) + 2, seed)
  const phase = new Float32Array(cells.length)
  const weight = new Float32Array(cells.length)
  cells.forEach((i, n) => {
    const [x, y] = [i % w, Math.floor(i / w)]
    const along = (x * towards[0] + y * towards[1]) / reach / length
    phase[n] = along + uneven * (noise(x / patch, y / patch) - 0.5) * 2
    const near = far + ((1 - far) * (y - top)) / Math.max(1, bottom - top)
    weight[n] = near * (strength ? strength[i] : 1)
  })
  return (frame, t) => {
    // Small waves ride on large ones: each moves what is drawn already.
    const before = frame.slice()
    for (let n = 0; n < cells.length; n++) {
      const i = cells[n]
      const turn = TAU * (times * t - phase[n])
      // Water goes in circles: up and forward on the crest, back in the trough.
      const go = (Math.sin(turn) - Math.sin(-TAU * phase[n])) * 0.5 * weight[n]
      const lift = (Math.cos(turn) - Math.cos(TAU * phase[n])) * 0.5 * weight[n]
      const x = (i % w) - Math.round(amount[0] * go)
      const y = Math.floor(i / w) - Math.round(amount[1] * lift)
      if (x < 0 || y < 0 || x >= w || y >= h) continue
      const from = y * w + x
      if (mask[from]) frame[i] = before[from]
    }
  }
}