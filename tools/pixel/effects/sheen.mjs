/** Light that runs over grass or leaves with each gust, one shade up in the palette. */
import { clumps } from '../motion.mjs'

/** @param settings layer, clump [w, h], from: how strong a gust must be (-1 to 1), step */
export function sheen(scene, settings) {
  const { width: w, height: h, palette, wind, seed } = scene
  const { clump = [5, 4], from = 0.35, step = 0.055, uneven = 0.5 } = settings
  const mask = scene.layer(settings.layer)
  const lighter = palette.shade(step)
  const { of, list } = clumps(w, h, clump, seed)
  // The darkest gaps stay dark, which keeps the depth.
  const dark = settings.dark ?? 0.24
  return (frame, t) => {
    const lit = list.map((c) => wind(c.x, c.y, t) > from + (c.own - 0.5) * uneven)
    for (let i = 0; i < frame.length; i++)
      if (mask[i] && lit[of[i]] && palette.lab[frame[i]][0] > dark) frame[i] = lighter[frame[i]]
  }
}