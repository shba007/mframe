/**
 * The moving parts a recipe can use. Each effect gets the scene and its settings once, and
 * returns a function that draws one frame: `(frame, t) => void`, with `t` from 0 to 1.
 */
import { canopy } from './canopy.mjs'
import { clouds } from './clouds.mjs'
import { flicker } from './flicker.mjs'
import { glow } from './glow.mjs'
import { lean } from './lean.mjs'
import { litter } from './litter.mjs'
import { meteor } from './meteor.mjs'
import { particles } from './particles.mjs'
import { pour } from './pour.mjs'
import { precipitation } from './precipitation.mjs'
import { ripples } from './ripples.mjs'
import { shimmer } from './shimmer.mjs'
import { smoke } from './smoke.mjs'
import { sway } from './sway.mjs'
import { swell } from './swell.mjs'
import { twinkle } from './twinkle.mjs'

export const EFFECTS = {
  sway,
  lean,
  canopy,
  particles,
  litter,
  smoke,
  clouds,
  flicker,
  shimmer,
  swell,
  ripples,
  pour,
  glow,
  twinkle,
  meteor,
  precipitation,
}

/** What each effect can be told. A setting that is not here is a typing mistake. */
export const SETTINGS = {
  sway: 'amount clump far anchor reach bend flutter lift behind',
  lean: 'trees amount times',
  canopy: 'gaps colors size light follow amount flutter',
  particles: 'sprite count area from travel loops wobble only colors blink tumble',
  litter: 'still moving travel colors largest',
  smoke: 'at rise drift puffs size color strength',
  clouds: 'behind drift steps',
  flicker: 'step changes calm',
  shimmer: 'amount glints step length',
  swell: 'amount length towards times far uneven',
  ripples: 'count size flat step',
  pour: 'streak travel step share always',
  glow: 'patch travel step levels share',
  twinkle: 'share step',
  meteor: 'from at gone',
  precipitation: 'kind count slant layers strength color',
}

/** Draws its whole layer anew, so the painted one is taken out of the scene first. */
export const REPLACES = new Set(['canopy'])

/** Drawn over the scene, so these may cross parts that stand still. */
export const OVERLAYS = new Set(['particles', 'smoke', 'precipitation'])