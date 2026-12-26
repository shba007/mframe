/**
 * Makes a piece: draw on the art grid → cut out what moves → animate → check → save.
 * Four painted shapes are drawn and animated, and the other six are cut from those, so every
 * shape shows the same scene with the same leaves in the same gusts.
 */
import fs from 'node:fs'
import path from 'node:path'
import { toVariation } from '../lib/collections.mjs'
import { sha256, writeAtomic } from '../lib/files.mjs'
import { cutOut } from '../lib/image-server.mjs'
import { decodeImage, encodePng } from '../lib/raster.mjs'
import { versionName } from '../lib/store.mjs'
import { animate } from './animate.mjs'
import { DEFAULTS, SCALE, chooseColors, drawArt, prepare } from './draw.mjs'
import { soften } from './soften.mjs'
import { decodeLoop, encodeLoop, enlarge, toRgbBytes } from './encode.mjs'
import { FIND } from './find.mjs'
import { grow, maskToGrid, polygonMask, withoutColors, withoutColorsOf } from './layers.mjs'
import { Palette } from './palette.mjs'
import { flatten } from './pixelize.mjs'
import { boxIn, cutArt, placeIn, planViews } from './views.mjs'
import { checkArt, checkLoop, checkSameScene, checkVideo, motionMap } from './verify.mjs'

const key = (value) => sha256(JSON.stringify(value)).slice(0, 10)

/** Puts every painted shape on the art grid, all in one set of colours. */
function drawAll(pictures, settings = {}) {
  const all = { ...DEFAULTS, ...settings }
  const prepared = Object.entries(pictures).map(([aspect, image]) => {
    const grid = { width: image.width / SCALE, height: image.height / SCALE }
    return [aspect, prepare(image, grid, all)]
  })
  const palette = chooseColors(
    prepared.map(([, p]) => p),
    all,
  )
  const arts = Object.fromEntries(prepared.map(([a, p]) => [a, drawArt(p, palette, all)]))
  return { palette, arts }
}

/**
 * How much of its effect every pixel of a layer gets, from 0 to 1: less near its edge, and
 * with `pale` only where the picture is pale and grey, as falling water and mist are.
 */
function strengthOf(mask, { width, height, pixels, palette }, fade, pale) {
  const even = soften(soften(Float32Array.from(mask), width, height, fade), width, height, fade)
  return even.map((v, i) => {
    if (!mask[i]) return 0
    const inside = Math.max(0, v * 2 - 1)
    if (!pale) return inside
    const [L, a, b] = palette.lab[pixels[i]]
    const light = Math.max(0, Math.min(1, (L - 0.36) / 0.2))
    return inside * light * Math.max(0, Math.min(1, (0.055 - Math.hypot(a, b)) / 0.02))
  })
}

async function cutLayers(specs, painting, art, { work, server, log, name }) {
  const { width: w, height: h } = art
  const layers = {}
  const strength = {}
  const png = encodePng(painting)
  const id = sha256(png).slice(0, 10)
  const cut = async (spec) => {
    const scaled = (v, i) => Math.round(v * (i % 2 ? painting.height : painting.width))
    const where = spec.box ? { box: spec.box.map(scaled) } : { point: spec.point.map(scaled) }
    const file = path.join(work, `${name}-cut-${key([id, where])}.png`)
    if (!fs.existsSync(file)) {
      log(`  cutting out ${JSON.stringify(where)}…`)
      writeAtomic(file, await cutOut(server, { png, ...where }))
    }
    return maskToGrid(decodeImage(fs.readFileSync(file)), w, h)
  }
  for (const [layer, spec] of Object.entries(specs)) {
    let mask = new Uint8Array(w * h)
    for (const part of spec.parts ?? [spec]) {
      let own
      if (part.layer) own = layers[part.layer]
      else if (part.find) own = FIND[part.find](art)
      else own = part.polygon ? polygonMask(part.polygon, w, h) : await cut(part)
      if (!own) throw new Error(`"${layer}" uses "${part.layer}", which must come before it`)
      mask = mask.map((on, i) => ((part.minus ? on && !own[i] : on || own[i]) ? 1 : 0))
    }
    if (spec.grow) mask = grow(mask, w, h, spec.grow)
    if (spec.within) {
      const area = polygonMask(spec.within, w, h)
      mask = mask.map((on, i) => on && area[i])
    }
    for (const other of spec.without ?? [])
      mask = mask.map((on, i) => (on && !layers[other][i] ? 1 : 0))
    if (spec.notColors) mask = withoutColors(mask, spec.notColors, art, spec.reachColors)
    if (spec.shrink) mask = grow(mask, w, h, -spec.shrink)
    if (spec.seeThrough) mask = withoutColorsOf(mask, layers[spec.seeThrough], art)
    layers[layer] = mask
    if (spec.fade) strength[layer] = strengthOf(mask, art, spec.fade, spec.pale)
  }
  return { layers, strength }
}

function savePicture(file, { width, height }, pixels, palette, scale) {
  const image = { width, height, data: toRgbBytes(pixels, palette) }
  writeAtomic(file, encodePng(scale > 1 ? enlarge(image, scale) : image))
}

/** Pictures for judging a piece by eye: its layers in colour and where it moves. */
function saveProofs(work, name, scene, quiet, count) {
  const { width, height, pixels, palette, layers } = scene
  const grey = Array.from({ length: 256 }, (_, v) => [v, v, v])
  const map = motionMap(quiet, count, pixels.length)
  const bright = Uint8Array.from(map, (v) => Math.min(255, Math.round(v * 400)))
  savePicture(path.join(work, `${name}-motion.png`), scene, bright, new Palette(grey), 1)
  const tints = [
    [255, 90, 90],
    [90, 200, 255],
    [255, 220, 80],
    [140, 255, 120],
    [220, 130, 255],
    [255, 160, 60],
  ]
  const data = toRgbBytes(pixels, palette)
  Object.values(layers).forEach((mask, n) =>
    mask.forEach((on, i) => {
      if (on)
        for (let c = 0; c < 3; c++)
          data[i * 3 + c] = (data[i * 3 + c] + tints[n % tints.length][c]) >> 1
    }),
  )
  writeAtomic(path.join(work, `${name}-layers.png`), encodePng({ width, height, data }))
}

/** The effects of one shape: a bush beside a tall picture is not in it, so it cannot sway. */
export const effectsFor = (effects, layers) =>
  effects.filter(({ layer, from, only }) =>
    [layer, typeof from === 'string' && from, only].every((name) => !name || layers[name]),
  )

/** The moving scene of one painted shape: `frame(n)` gives its art. */
async function buildScene(recipe, painting, art, palette, own, context) {
  const { width, height } = art
  const box = boxIn(own, painting)
  const placed = placeIn(recipe, art, box)
  const drawn = { ...art, palette }
  const { layers, strength } = await cutLayers(placed.layers, painting, drawn, context)
  // Something in the added part, such as gravel below the scene, is not in every shape.
  const isOutside = ({ polygon }) =>
    polygon &&
    [0, 1].some((i) => polygon.every((p) => p[i] <= 0) || polygon.every((p) => p[i] >= 1))
  for (const [name, spec] of Object.entries(placed.layers)) if (isOutside(spec)) delete layers[name]
  let clean = art
  for (const [name, spec] of Object.entries(placed.layers))
    if (spec.flat && layers[name])
      clean = flatten(clean, layers[name], palette, spec.flat === true ? {} : spec.flat)
  const { seed } = recipe
  const { wind } = placed
  const effects = effectsFor(placed.effects, layers)
  return { width, height, pixels: clean.pixels, palette, layers, strength, effects, wind, seed }
}

/** Remembers what was drawn, because checks and several shapes ask for the same frames. */
function cached(draw, count) {
  const done = new Map()
  return (n) => {
    const at = n % count
    if (n !== at) return draw(n, count)
    if (!done.has(at)) done.set(at, draw(at, count))
    return done.get(at)
  }
}

/** Draws every painted shape and checks it. Throws before anything is saved. */
export function drawPiece({ pictures, own, draw, sources }, { work, log }) {
  const { palette, arts } = drawAll(pictures, draw)
  fs.mkdirSync(work, { recursive: true })
  for (const [aspect, art] of Object.entries(arts)) {
    const { problems, report } = checkArt(art, palette, (sources ?? pictures)[aspect])
    log(`  ${aspect}: ${JSON.stringify(report)}`)
    if (problems.length) throw new Error(`${aspect}: ${problems.join('; ')}`)
  }
  const different = checkSameScene(arts, palette, own)
  if (different.length) throw new Error(different.join('; '))
  return { pictures, own, palette, arts }
}

const sizeOf = (cut) => ({ width: cut.width * SCALE, height: cut.height * SCALE })
const stillFile = (outDir, aspect) =>
  path.join(outDir, versionName({ style: 'pixel', motion: 'static', aspect }, 'png'))

/** Saves the still of every shape. */
export function saveStills({ own, palette, arts }, aspects, { outDir }) {
  return planViews(own, aspects, Object.keys(arts)).map(({ aspect, from, cut }) => {
    const url = stillFile(outDir, aspect)
    savePicture(url, cut, cutArt(arts[from].pixels, arts[from].width, cut), palette, SCALE)
    return { ...toVariation('static', 'pixel', sizeOf(cut), url, { origin: 'pixel' }), aspect }
  })
}

/**
 * Sets a drawn piece in motion and saves the loop of every shape.
 * @param piece   what `drawPiece` returns, or a saved still from `still.mjs`
 * @param stills  the saved stills by shape. The loop then starts exactly on them. Without
 *                them, the first picture of the loop is saved as the still.
 */
export async function animatePiece(piece, recipe, { aspects, stills }, context) {
  const { pictures, own, palette, arts } = piece
  const { work, outDir, log } = context
  const views = planViews(own, aspects, Object.keys(arts))
  const { fps } = recipe
  const count = recipe.seconds * fps
  const made = []
  for (const [from, art] of Object.entries(arts)) {
    const parts = views.filter((v) => v.from === from)
    if (!parts.length) continue
    const name = from.replace(':', 'x')
    const scene = await buildScene(recipe, pictures[from], art, palette, own, { ...context, name })
    scene.rest = Boolean(stills)
    const frame = cached(animate(scene), count)
    const quiet = cached(animate(scene, { overlays: false }), count)
    savePicture(path.join(work, `${name}-art.png`), scene, scene.pixels, palette, 1)
    saveProofs(work, name, scene, quiet, count)
    const seen = checkLoop(scene, frame, quiet, count)
    log(`  ${from} moves: ${JSON.stringify(seen.report)}`)
    if (seen.problems.length) throw new Error(`${from}: ${seen.problems.join('; ')}`)
    const save = async ({ aspect, cut }) => {
      const file = versionName({ style: 'pixel', aspect, motion: 'live' }, 'mp4')
      const video = path.join(work, file)
      const part = (n) => cutArt(frame(n), art.width, cut)
      const grid = { width: cut.width, height: cut.height, fps, count }
      await encodeLoop(video, { ...grid, palette, scale: SCALE, frame: part })
      const { problems } = checkVideo(decodeLoop(video, grid), part, palette)
      if (problems.length) throw new Error(`${aspect}: ${problems.join('; ')}`)
      const size = sizeOf(cut)
      const megabytes = (fs.statSync(video).size / 1024 / 1024).toFixed(1)
      log(`  ${aspect}: ${size.width}×${size.height}, ${megabytes} MB`)
      fs.mkdirSync(outDir, { recursive: true })
      fs.renameSync(video, path.join(outDir, file))
      const url = stills?.[aspect] ?? stillFile(outDir, aspect)
      const live = { video: path.join(outDir, file), origin: 'pixel' }
      const loop = { ...toVariation('live', 'pixel', size, url, live), aspect }
      if (stills) return [loop]
      savePicture(url, cut, part(0), palette, SCALE)
      return [loop, { ...toVariation('static', 'pixel', size, url, { origin: 'poster' }), aspect }]
    }
    // Two videos at a time keep the computer usable.
    for (let i = 0; i < parts.length; i += 2)
      made.push(...(await Promise.all(parts.slice(i, i + 2).map(save))).flat())
  }
  return made
}

/** Five colours of a piece, dark to light, for the app. */
const swatches = (palette) =>
  [0.1, 0.3, 0.5, 0.7, 0.9].map((at) => {
    const rgb = palette.rgb[Math.floor(at * palette.size)]
    return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`
  })

/** What a drawn scene is called in its collection. */
export const describe = (recipe, palette) => ({
  id: recipe.id,
  title: recipe.title,
  ...(recipe.personal ? { personal: true } : {}),
  author: recipe.author ?? 'MFrame',
  tags: recipe.tags ?? [],
  palette: swatches(palette),
})