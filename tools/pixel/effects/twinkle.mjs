/** Stars: each gets a little brighter and fainter by itself, and some stay as they are. */
import { fillBehind, grow } from '../layers.mjs'
import { TAU } from '../motion.mjs'
import { random } from '../random.mjs'

/** @param settings layer: the stars, share: how many twinkle, step: how much brighter they get */
export function twinkle(scene, settings) {
  const { width: w, height: h, art, palette, seed } = scene
  const { share = 0.6, step = 0.09 } = settings
  const mask = scene.layer(settings.layer)
  const sky = fillBehind({ width: w, height: h, pixels: art }, grow(mask, w, h, 1))
  const lighter = palette.shade(step)
  // Each table is for the whole palette, so one for each colour of the sky is enough.
  const tables = new Map()
  const dimmed = (i, much) => {
    const key = `${sky[i]}:${much}`
    if (!tables.has(key)) tables.set(key, palette.blend(palette.rgb[sky[i]], much))
    return tables.get(key)[art[i]]
  }
  const next = random(seed)
  const seen = new Uint8Array(w * h)
  const stars = []
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue
    const cells = [start]
    seen[start] = 1
    for (let n = 0; n < cells.length; n++)
      for (const d of [-1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1]) {
        const to = cells[n] + d
        if (to < 0 || to >= mask.length || !mask[to] || seen[to]) continue
        seen[to] = 1
        cells.push(to)
      }
    if (next() > share) continue
    stars.push({
      times: 1 + Math.floor(next() * 4),
      phase: next(),
      looks: cells.map((i) => [i, dimmed(i, 0.75), dimmed(i, 0.4), lighter[art[i]]]),
    })
  }
  return (frame, t) => {
    for (const { times, phase, looks } of stars) {
      const v = Math.sin(TAU * (times * t + phase)) - Math.sin(TAU * phase)
      if (Math.abs(v) < 0.45) continue
      const look = v < -1.1 ? 1 : v < 0 ? 2 : 3
      for (const look4 of looks) frame[look4[0]] = look4[look]
    }
  }
}