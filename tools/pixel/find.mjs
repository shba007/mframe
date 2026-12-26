/**
 * Finds what could move in finished art, by how it looks: a first guess for a recipe. A layer
 * with `"find": "sky"` uses it, and outlines (`within`, `without`) correct it.
 */
import { soften } from './soften.mjs'

const planesOf = ({ pixels, palette }) =>
  [0, 1, 2].map((c) => Float32Array.from(pixels, (p) => palette.lab[p][c]))

/** How much the lightness differs within `radius` of every pixel. */
function busy(L, w, h, radius) {
  const mean = soften(L, w, h, radius)
  const square = soften(
    L.map((v) => v * v),
    w,
    h,
    radius,
  )
  return mean.map((m, i) => Math.sqrt(Math.max(0, square[i] - m * m)))
}

/** Rounds a rough guess off: no lone pixels, no pinholes. */
const tidy = (mask, w, h, radius = 3) =>
  Uint8Array.from(soften(Float32Array.from(mask), w, h, radius), (v) => (v > 0.5 ? 1 : 0))

/**
 * Everything above the skyline: each column goes down through pixels that pass `test`, and
 * over small things such as clouds. Columns that run on, through haze or calm water, follow
 * their neighbours.
 */
function aboveSkyline(test, w, h) {
  const line = Array.from({ length: w }, (_, x) => {
    let end = 0
    for (let y = 0; y < h && y - end < h / 30; y++) if (test[y * w + x]) end = y + 1
    return end
  })
  const reach = Math.round(w / 8)
  const level = line.map((_, x) => {
    const near = line.slice(Math.max(0, x - reach), x + reach + 1).toSorted((p, q) => p - q)
    return near[Math.floor(near.length / 2)]
  })
  return Uint8Array.from({ length: w * h }, (_, i) => {
    const [x, y] = [i % w, Math.floor(i / w)]
    return y < Math.min(line[x], level[x] + h / 12) ? 1 : 0
  })
}

/** Small light things of any length, such as a shooting star. */
function bright(art) {
  const { width: w, height: h } = art
  const [L] = planesOf(art)
  const near = soften(L, w, h, 4)
  const wide = soften(L, w, h, 12)
  return Uint8Array.from(L, (v, i) => (v - near[i] > 0.045 && wide[i] < 0.62 ? 1 : 0))
}

function stars(art) {
  const { width: w, height: h } = art
  const dots = bright(art)
  // A star is small; a lit ridge is not.
  const size = soften(Float32Array.from(dots), w, h, 5)
  return Uint8Array.from(dots, (on, i) => (on && size[i] < 0.12 ? 1 : 0))
}

function sky(art) {
  const { width: w, height: h } = art
  const [L] = planesOf(art)
  // Stars are part of the sky, so they are taken out before measuring.
  const lone = stars(art)
  const near = soften(L, w, h, 4)
  const calm = busy(
    L.map((v, i) => (lone[i] ? near[i] : v)),
    w,
    h,
    3,
  ).map((v) => (v < 0.032 ? 1 : 0))
  return aboveSkyline(tidy(calm, w, h), w, h)
}

function leaves(art) {
  const { width: w, height: h } = art
  const [L, a, b] = planesOf(art)
  const rough = busy(L, w, h, 3)
  const [green, warm] = [soften(a, w, h, 3), soften(b, w, h, 3)]
  const mask = L.map((_, i) => (rough[i] > 0.022 && green[i] < -0.008 && warm[i] > 0.012 ? 1 : 0))
  return tidy(mask, w, h, 4)
}

/** Water lies in flat streaks: it changes much more from row to row than along a row. */
function water(art) {
  const { width: w, height: h } = art
  const [L] = planesOf(art)
  const [down, along] = [new Float32Array(w * h), new Float32Array(w * h)]
  for (let i = 0; i < w * (h - 1); i++) {
    down[i] = Math.abs(L[i] - L[i + w])
    along[i] = i % w < w - 1 ? Math.abs(L[i] - L[i + 1]) : 0
  }
  const [rows, columns] = [soften(down, w, h, 10), soften(along, w, h, 10)]
  const above = sky(art)
  const mask = rows.map((v, i) => (v > 0.003 && v > columns[i] * 1.45 && !above[i] ? 1 : 0))
  return tidy(mask, w, h, 8)
}

function lights(art) {
  const { width: w, height: h } = art
  const [L, , b] = planesOf(art)
  const wide = soften(L, w, h, 24)
  return tidy(
    L.map((v, i) => (v > 0.6 && v - wide[i] > 0.16 && b[i] > 0.03 && wide[i] < 0.55 ? 1 : 0)),
    w,
    h,
    1,
  )
}

export const FIND = { sky, stars, bright, leaves, water, lights }

/** What each find usually needs, as a start. */
const IDEAS = {
  stars: { type: 'twinkle', share: 0.6 },
  sky: { type: 'clouds', drift: 8 },
  water: { type: 'shimmer', amount: 2, glints: 0.08, step: 0.05 },
  leaves: { type: 'sway', amount: 2, clump: [6, 6], behind: false, flutter: 0.25 },
  lights: { type: 'flicker', step: 0.04 },
}

/** A recipe with a layer for everything found in `art` that is large enough to matter. */
export function suggest(id, collection, art) {
  const layers = {}
  const above = FIND.sky(art)
  const [L] = planesOf(art)
  const light =
    above.reduce((sum, on, i) => sum + on * L[i], 0) / above.reduce((n, on) => n + on, 1)
  const night = light < 0.55
  const effects = []
  const found = {}
  for (const name of Object.keys(IDEAS)) {
    // Only a dark sky has stars; what looks like them elsewhere is light on leaves or foam.
    const mask = FIND[name](art).map((on, i) => (name === 'stars' && !(night && above[i]) ? 0 : on))
    const share = mask.reduce((sum, on) => sum + on, 0) / mask.length
    found[name] = share
    if (share < (name === 'stars' || name === 'lights' ? 0.0002 : 0.02)) continue
    layers[name] = { find: name, ...(name === 'water' && { fade: 6 }) }
    effects.push({ ...IDEAS[name], layer: name })
  }
  // A clear night sky has no clouds to drift.
  if (layers.stars) effects.splice(0, effects.length, ...effects.filter((e) => e.layer !== 'sky'))
  return { found, recipe: { id, collection, seed: 1, seconds: 8, fps: 12, layers, effects } }
}