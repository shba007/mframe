/**
 * Clouds that drift slowly in flat bands. A sky cannot move on and also be back after eight
 * seconds, so two copies drift half a loop apart, and each takes over while the other jumps
 * back unseen. They are never mixed: between them only thin slivers at the cloud edges
 * differ, and those change over in small ragged pieces.
 */
import { fillBehind } from '../layers.mjs'
import { cellNoise } from '../random.mjs'

/**
 * @param settings
 *   layer   the sky
 *   behind  layers the sky continues behind, such as a crown drawn by `canopy`
 *   drift   art pixels a cloud moves per loop; more than 12 starts to look like fading
 *   steps   how often per loop the sky moves on (default 48), to keep it calm
 */
export function clouds(scene, settings) {
  const { width: w, height: h, art, seed } = scene
  const { drift = 8, steps = 48, behind = [] } = settings
  const sky = scene.layer(settings.layer)
  const area = sky.slice()
  // Of what is behind the other layers, only what borders on sky is sky.
  const hidden = new Uint8Array(w * h)
  // On a still, nothing takes what is in front away, so no sky is drawn there.
  for (const name of scene.rest ? [] : behind)
    scene.layer(name).forEach((on, i) => on && (hidden[i] = 1))
  fillBehind({ width: w, height: h, pixels: sky }, hidden).forEach((v, i) => {
    if (hidden[i] && v) area[i] = 1
  })
  const full = fillBehind(
    { width: w, height: h, pixels: art },
    sky.map((on) => 1 - on),
  )

  const own = Float32Array.from(area, (_, i) =>
    cellNoise((i % w) >> 1, Math.floor(i / w) >> 1, seed),
  )
  const sample = (x, row) => full[row + Math.max(0, Math.min(w - 1, Math.round(x)))]
  return (frame, time) => {
    const t = Math.floor((time % 1) * steps + 1e-6) / steps
    const [a, b] = [t, (t + 0.5) % 1]
    const share = 1 - Math.abs(2 * a - 1)
    for (let row = 0; row < w * h; row += w)
      for (let x = 0; x < w; x++) {
        const i = row + x
        if (area[i]) frame[i] = sample(x - drift * ((share > own[i] ? a : b) - 0.5), row)
      }
  }
}