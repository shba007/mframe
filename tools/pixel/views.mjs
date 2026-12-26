/**
 * The shapes of a piece. All of them show one and the same picture: four are painted, each
 * holding the whole scene, and the others are cut from those without touching the scene.
 */
import { ASPECTS } from '../../src/utils/aspects.ts'
import { bestTrim } from '../lib/trim.mjs'
import { TARGETS, planLayout } from '../outpaint/plan.mjs'
import { SCALE } from './draw.mjs'

/** Shapes that the others are cut from, in the order they are made. */
export const PAINTED = {
  '16:9': TARGETS.landscape,
  '21:9': { width: 2520, height: 1080 },
  '4:3': { width: 1600, height: 1200 },
  '9:20': TARGETS.portrait,
}

/** The widest and tallest shapes grow from the one before them, so less is invented at once. */
export const GROWS_FROM = { '21:9': '16:9', '9:20': '4:3' }

const cells = (v) => Math.floor(v / SCALE)

/** Where the scene is in a painted shape, on the art grid. */
export function boxIn(own, size) {
  const { box } = planLayout(own, size)
  return {
    x: box.x / SCALE,
    y: box.y / SCALE,
    width: box.width / SCALE,
    height: box.height / SCALE,
  }
}

/** A photo is often a hair off its shape, 1922 rows for 1920. Then the shape is the photo. */
function sceneItself(own, sizes, aspect) {
  const [across, down] = aspect.split(':').map(Number)
  if (Math.abs((own.width * down) / (own.height * across) - 1) > 0.01) return null
  const [source] = sizes
    .map((size) => ({ ...size, box: planLayout(own, size).box }))
    .sort((a, b) => b.box.width - a.box.width)
  return source && { source, cut: source.box }
}

/**
 * @param own     size of the scene: the original picture
 * @param aspects the shapes that are wanted
 * @param painted the painted shapes there are
 * @returns [{ aspect, from, cut }]: the painted shape it is part of, and which part, in art pixels
 */
export function planViews(own, aspects = ASPECTS, painted = Object.keys(PAINTED)) {
  const sizes = painted.map((aspect) => ({ aspect, ...PAINTED[aspect] }))
  return aspects.flatMap((aspect) => {
    if (painted.includes(aspect)) {
      const { width, height } = PAINTED[aspect]
      return [
        { aspect, from: aspect, cut: { x: 0, y: 0, width: cells(width), height: cells(height) } },
      ]
    }
    const best = bestTrim(own, sizes, aspect) ?? sceneItself(own, sizes, aspect)
    if (!best) return []
    const { x, y, width, height } = best.cut
    // Whole art pixels: rounded outwards, so that the scene stays complete.
    const [left, top] = [cells(x), cells(y)]
    const right = Math.min(cells(best.source.width), Math.ceil((x + width) / SCALE))
    const bottom = Math.min(cells(best.source.height), Math.ceil((y + height) / SCALE))
    const cut = { x: left, y: top, width: right - left, height: bottom - top }
    return [{ aspect, from: best.source.aspect, cut }]
  })
}

/** One part of an art grid of palette numbers. */
export function cutArt(pixels, width, cut) {
  if (cut.width === width && cut.width * cut.height === pixels.length) return pixels
  const out = new Uint8Array(cut.width * cut.height)
  for (let y = 0; y < cut.height; y++) {
    const from = (y + cut.y) * width + cut.x
    out.set(pixels.subarray(from, from + cut.width), y * cut.width)
  }
  return out
}

const NUMBERS = ['amount', 'rise', 'drift', 'size', 'length']
const PAIRS = ['clump', 'travel', 'amount', 'patch']

/**
 * A recipe's layers and effects for one shape. Places are fractions of the scene, and lengths
 * are art pixels of the scene at 960 wide. A corner on the scene's edge goes on to the edge
 * of the shape, so a sky or a meadow includes what was added to it. Numbers
 * below 0 or above 1 are places in the added part.
 */
export function placeIn({ layers = {}, effects = [], wind }, { width, height }, box) {
  const k = box.width / 960
  const along = (v, start, size, whole) => (start + v * size) / whole
  const at = ([x, y]) => [along(x, box.x, box.width, width), along(y, box.y, box.height, height)]
  const open = ([x, y]) => {
    const [u, v] = at([x, y])
    return [x === 0 || x === 1 ? x : u, y === 0 || y === 1 ? y : v]
  }
  const layer = (spec) => ({
    ...spec,
    ...(spec.parts && { parts: spec.parts.map(layer) }),
    ...(spec.point && { point: at(spec.point) }),
    ...(spec.box && { box: [...at(spec.box.slice(0, 2)), ...at(spec.box.slice(2))] }),
    ...(spec.polygon && { polygon: spec.polygon.map(open) }),
    ...(spec.fade && { fade: Math.round(spec.fade * k) }),
    ...(spec.within && { within: spec.within.map(open) }),
  })
  const effect = (spec) => {
    const out = { ...spec }
    for (const key of NUMBERS) if (typeof spec[key] === 'number') out[key] = spec[key] * k
    for (const key of PAIRS) if (Array.isArray(spec[key])) out[key] = spec[key].map((v) => v * k)
    if (spec.wobble) out.wobble = [spec.wobble[0] * k, spec.wobble[1]]
    if (spec.at) out.at = at(spec.at)
    // `particles` start from a layer; a shooting star comes from a place.
    if (Array.isArray(spec.from)) out.from = at(spec.from)
    if (spec.trees)
      out.trees = spec.trees.map(([x, foot, top, half]) => {
        const [[u, v], [, tip]] = [at([x, foot]), at([x, top])]
        return [u, v, tip, (half * box.width) / width]
      })
    if (spec.anchor) out.anchor = at(spec.anchor)
    if (spec.reach) out.reach = (spec.reach * box.height) / height
    if (spec.area) out.area = [...open(spec.area.slice(0, 2)), ...open(spec.area.slice(2))]
    return out
  }
  return {
    layers: Object.fromEntries(Object.entries(layers).map(([name, spec]) => [name, layer(spec)])),
    effects: effects.map(effect),
    wind: { ...wind, length: (wind?.length ?? 390) * k },
  }
}