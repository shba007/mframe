/** Draws the frames of a piece from its still, its layers and its effects. */
import { EFFECTS, OVERLAYS, REPLACES } from './effects/index.mjs'
import { fillBehind, grow } from './layers.mjs'
import { makeWind } from './motion.mjs'
import { seedFor } from './random.mjs'

/**
 * @param piece { width, height, pixels, palette, layers, effects, wind, seed, rest }: with
 *              `rest`, the first frame is the still itself
 * @returns `(frameNumber, frameCount) => Uint8Array` of palette numbers
 */
export function animate(piece, { overlays = true } = {}) {
  const { width, height, pixels, palette, layers, strength, effects, seed, rest } = piece
  const layer = (name) => {
    if (!layers[name]) throw new Error(`An effect uses the layer "${name}", which does not exist`)
    return layers[name]
  }
  const wind = makeWind(piece.wind)
  // A redrawn crown also covers its painted rim. On a still, the rim stays as it is.
  const rim = rest ? 0 : 1
  let art = pixels
  for (const effect of effects)
    if (REPLACES.has(effect.type))
      art = fillBehind(
        { width, height, pixels: art },
        grow(layer(effect.layer), width, height, rim),
      )
  const draw = effects
    .filter(({ type }) => overlays || !OVERLAYS.has(type))
    .map(({ type, ...settings }, i) => {
      if (!EFFECTS[type]) throw new Error(`Unknown effect "${type}"`)
      const own = seedFor(seed, `${type}:${settings.name ?? settings.layer ?? i}`)
      return EFFECTS[type](
        { width, height, art, painted: pixels, palette, wind, layer, strength, rest, seed: own },
        settings,
      )
    })
  return (number, count) => {
    const frame = art.slice()
    for (const effect of draw) effect(frame, (number % count) / count)
    return frame
  }
}