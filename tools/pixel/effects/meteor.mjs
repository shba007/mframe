/** A painted shooting star: it burns out from its tail, and flies again before the loop ends. */
import { fillBehind, grow } from '../layers.mjs'

/**
 * @param settings
 *   layer    the painted streak
 *   from, at [x, y] where it comes from and where its head is, as fractions
 *   gone     [when it has burnt out, when it comes back], from 0 to 1 (default [0.1, 0.86])
 */
export function meteor(scene, settings) {
  const { width: w, height: h, art } = scene
  const [out, back] = settings.gone ?? [0.1, 0.86]
  const mask = grow(scene.layer(settings.layer), w, h, 1)
  const sky = fillBehind({ width: w, height: h, pixels: art }, mask)
  const [x0, y0] = [settings.from[0] * w, settings.from[1] * h]
  const [dx, dy] = [settings.at[0] * w - x0, settings.at[1] * h - y0]
  const size = dx * dx + dy * dy
  const cells = []
  mask.forEach((on, i) => {
    if (on) cells.push([i, (((i % w) - x0) * dx + (Math.floor(i / w) - y0) * dy) / size])
  })
  return (frame, t) => {
    // Which part of the way is lit.
    let [low, high] = [2, 2]
    if (t < out) [low, high] = [-1 + 2.1 * (t / out), 2]
    else if (t >= back) [low, high] = [-1, 1.2 * Math.min(1, (t - back) / 0.06)]
    for (const [i, u] of cells) if (u < low || u > high) frame[i] = sky[i]
  }
}