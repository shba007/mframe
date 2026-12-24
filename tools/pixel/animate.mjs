/** Draws the frames of a piece from its still, its layers and its effects. */
import { EFFECTS, OVERLAYS, REPLACES } from './effects/index.mjs'
import { fillBehind, grow } from './layers.mjs'
import { makeWind } from './motion.mjs'
import { seedFor } from './random.mjs'

/**
 * @param piece { width, height, pixels, palette, layers, effects, wind, seed }
 * @returns `(frameNumber, frameCount) => Uint8Array` of palette numbers
 */
export function animate(piece, { overlays = true } = {}) {
  const { width, height, pixels, palette, layers, effects, seed } = piece
  const layer = (name) => {
    if (!layers[name]) throw new Error(`An effect uses the layer "${name}", which does not exist`)
    return layers[name]
  }
  const wind = makeWind(piece.wind)
  let art = pixels
  for (const effect of effects)
    if (REPLACES.has(effect.type))
      art = fillBehind({ width, height, pixels: art }, grow(layer(effect.layer), width, height, 1))
  const draw = effects
    .filter(({ type }) => overlays || !OVERLAYS.has(type))
    .map(({ type, ...settings }, i) => {
      if (!EFFECTS[type]) throw new Error(`Unknown effect "${type}"`)
      const own = seedFor(seed, `${type}:${settings.name ?? settings.layer ?? i}`)
      return EFFECTS[type](
        { width, height, art, painted: pixels, palette, wind, layer, seed: own },
        settings,
      )
    })
  return (number, count) => {
    const frame = art.slice()
    for (const effect of draw) effect(frame, (number % count) / count)
    return frame
  }
}