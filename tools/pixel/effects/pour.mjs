/**
 * Falling water. The painted water stays where it is, and streaks of lighter and darker water
 * run down through it, faster and brighter where there is more of it. Mist is the same with
 * wide soft patches that go sideways.
 */
import { cellNoise } from '../random.mjs'
import { loopNoise } from './noise.mjs'

/**
 * @param settings
 *   layer    the water; with `fade` it gets weaker towards its edge
 *   streak   [width, length] of a streak, in art pixels
 *   travel   [x, y] art pixels the water moves per loop, about
 *   step     how much lighter or darker a streak is
 *   share    how much of the water is streaks, from 0 to 1
 *   always   the streaks run from the first moment. Without it a still starts without them, and
 *            strong ones would be seen to fade in once per loop
 */
export function pour(scene, settings) {
  const { width: w, height: h, palette, seed } = scene
  const { streak = [2.5, 22], travel = [0, 420], step = 0.05, share = 0.45, always } = settings
  const mask = scene.layer(settings.layer)
  const strength = scene.strength?.[settings.layer]
  const [cols, rows] = [Math.ceil(w / streak[0]) + 1, Math.ceil(h / streak[1]) + 1]
  // Whole rounds of the pattern per loop, so that it closes.
  const trips = [0, 1].map((i) => {
    const size = [cols, rows][i] * streak[i]
    return travel[i]
      ? Math.sign(travel[i]) * Math.max(1, Math.round(Math.abs(travel[i]) / size))
      : 0
  })
  const near = loopNoise(cols, rows, seed)
  const wide = loopNoise(cols, rows, seed + 1)
  const [up, more] = [palette.shade(step), palette.shade(step * 2)]
  const down = palette.shade(-step)
  const cells = []
  mask.forEach((on, i) => on && cells.push(i))
  const own = scene.rest
    ? null
    : cells.map((i) => cellNoise((i % w) >> 1, Math.floor(i / w) >> 1, seed) * 0.08)
  const lit = (i, time) => {
    const x = i % w
    const u = x / streak[0]
    const v = (i - x) / w / streak[1]
    const a = near(u - trips[0] * time * cols, v - trips[1] * time * rows)
    // A second, slower layer keeps the pattern from looking like a moving picture.
    const b = wide(u + 0.5, v - Math.sign(trips[1] || 0) * time * rows)
    return 0.62 * a + 0.38 * b
  }
  // On a still, light is what differs from its first moment.
  const first = scene.rest && !always && Float32Array.from(cells, (i) => lit(i, 0))
  return (frame, t) => {
    const time = t % 1
    cells.forEach((i, n) => {
      const raw = first ? 0.75 * (lit(i, time) - first[n]) : lit(i, time) + (own?.[n] ?? 0) - 0.5
      const force = raw * (strength ? strength[i] : 1)
      const edge = 0.24 * (1 - share)
      if (force > edge + 0.13) frame[i] = more[frame[i]]
      else if (force > edge) frame[i] = up[frame[i]]
      else if (force < -edge - 0.03) frame[i] = down[frame[i]]
    })
  }
}