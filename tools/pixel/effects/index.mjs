/**
 * The moving parts a recipe can use. Each effect gets the scene and its settings once, and
 * returns a function that draws one frame: `(frame, t) => void`, with `t` from 0 to 1.
 */
import { canopy } from './canopy.mjs'
import { clouds } from './clouds.mjs'
import { flicker } from './flicker.mjs'
import { litter } from './litter.mjs'
import { particles } from './particles.mjs'
import { precipitation } from './precipitation.mjs'
import { sheen } from './sheen.mjs'
import { shimmer } from './shimmer.mjs'
import { smoke } from './smoke.mjs'
import { sway } from './sway.mjs'

export const EFFECTS = {
  sway,
  canopy,
  sheen,
  particles,
  litter,
  smoke,
  clouds,
  flicker,
  shimmer,
  precipitation,
}

/** Draws its whole layer anew, so the painted one is taken out of the scene first. */
export const REPLACES = new Set(['canopy'])

/** Drawn over the scene, so these may cross parts that stand still. */
export const OVERLAYS = new Set(['particles', 'smoke', 'precipitation'])