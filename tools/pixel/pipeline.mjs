/**
 * The stages for one shape of a piece: paint → pixelize → cut out → animate → check → save.
 * Paintings and cut-outs are kept in `store/pixel/.work/`, named after what they were made
 * from, so only what changed in the recipe is made again.
 */
import fs from 'node:fs'
import path from 'node:path'
import { readJson, sha256, writeAtomic, writeJson } from '../lib/files.mjs'
import { MODEL, cutOut, paintScene } from '../lib/image-server.mjs'
import { decodeImage, encodePng } from '../lib/raster.mjs'
import { animate } from './animate.mjs'
import { decodeLoop, encodeLoop, enlarge, toRgbBytes } from './encode.mjs'
import { grow, maskToGrid, polygonMask, withoutColors, withoutColorsOf } from './layers.mjs'
import { Palette, buildPalette } from './palette.mjs'
import { flatten, removeSpecks, shrink, toGrid } from './pixelize.mjs'
import { SHAPES, STYLE } from './recipe.mjs'
import { checkLoop, checkVideo, motionMap } from './verify.mjs'

const key = (value) => sha256(JSON.stringify(value)).slice(0, 10)

export const fileNames = (id, shape) => {
  const tall = shape === 'portrait' ? '-portrait' : ''
  return { video: `${id}${tall}-loop.mp4`, still: `${id}-${tall ? 'portrait' : 'landscape'}.png` }
}

export function crop({ width, height, data }, w, h) {
  const [x0, y0] = [(width - w) >> 1, (height - h) >> 1]
  if (x0 < 0 || y0 < 0) throw new Error(`the painting is smaller than ${w}×${h}`)
  const out = Buffer.allocUnsafe(w * h * 3)
  for (let y = 0; y < h; y++)
    data.copy(out, y * w * 3, ((y + y0) * width + x0) * 3, ((y + y0) * width + x0 + w) * 3)
  return { width: w, height: h, data: out }
}

/** The painting, from the work folder or the image server. */
export async function loadPainting({ recipe, shape, work, server, log }) {
  const { width, height, scale } = SHAPES[shape]
  const { prompt, seed = recipe.seed } = recipe.shapes[shape]
  // The model works in blocks of 16.
  const up = (v) => Math.ceil(v / 16) * 16
  const size = `${up(width * scale)}x${up(height * scale)}`
  const job = { prompt: `${prompt} ${recipe.style ?? STYLE}`, size, seed }
  const file = path.join(work, `${shape}-painting-${key([MODEL, job])}.png`)
  if (!fs.existsSync(file)) {
    log(`  painting the ${shape} scene…`)
    writeAtomic(file, await paintScene(server, job))
  }
  return crop(decodeImage(fs.readFileSync(file)), width * scale, height * scale)
}

/** One palette for all shapes, so the phone and the desktop match. */
export function choosePalette(recipe, paintings) {
  const small = paintings.map((p) => shrink(p, SHAPES.landscape.scale))
  return buildPalette(small, recipe.colors, recipe.seed, recipe.keepColors)
}

async function cutLayers({ recipe, shape, work, server, log }, painting, art) {
  const { width: w, height: h } = art
  const layers = {}
  const png = encodePng(painting)
  const id = sha256(png).slice(0, 10)
  const cut = async (spec) => {
    const scaled = (v, i) => Math.round(v * (i % 2 ? painting.height : painting.width))
    const where = spec.box ? { box: spec.box.map(scaled) } : { point: spec.point.map(scaled) }
    const file = path.join(work, `${shape}-cut-${key([id, where])}.png`)
    if (!fs.existsSync(file)) {
      log(`  cutting out ${JSON.stringify(where)}…`)
      writeAtomic(file, await cutOut(server, { png, ...where }))
    }
    return maskToGrid(decodeImage(fs.readFileSync(file)), w, h)
  }
  for (const [name, spec] of Object.entries(recipe.shapes[shape].layers ?? {})) {
    let mask = new Uint8Array(w * h)
    for (const part of spec.parts ?? [spec]) {
      const own = part.layer
        ? layers[part.layer]
        : part.polygon
          ? polygonMask(part.polygon, w, h)
          : await cut(part)
      if (!own) throw new Error(`"${name}" uses "${part.layer}", which must come before it`)
      mask = mask.map((on, i) => ((part.minus ? on && !own[i] : on || own[i]) ? 1 : 0))
    }
    if (spec.grow) mask = grow(mask, w, h, spec.grow)
    if (spec.within) {
      const area = polygonMask(spec.within, w, h)
      mask = mask.map((on, i) => on && area[i])
    }
    for (const other of spec.without ?? [])
      mask = mask.map((on, i) => (on && !layers[other][i] ? 1 : 0))
    if (spec.notColors) mask = withoutColors(mask, spec.notColors, art)
    if (spec.seeThrough) mask = withoutColorsOf(mask, layers[spec.seeThrough], art)
    layers[name] = mask
  }
  return layers
}

/** Everything that stands still: the art, its colours and its layers. */
export async function buildScene(context, painting, palette) {
  const { recipe, shape } = context
  const { scale } = SHAPES[shape]
  let art = removeSpecks(toGrid(painting, scale, palette), palette, recipe.specks)
  const layers = await cutLayers(context, painting, { ...art, palette })
  for (const [name, spec] of Object.entries(recipe.shapes[shape].layers ?? {}))
    if (spec.flat) art = flatten(art, layers[name], palette, spec.flat === true ? {} : spec.flat)
  return {
    ...art,
    palette,
    layers,
    effects: recipe.shapes[shape].effects ?? [],
    wind: recipe.wind,
    seed: recipe.seed,
  }
}

export function savePicture(file, { width, height }, pixels, palette, scale) {
  const image = { width, height, data: toRgbBytes(pixels, palette) }
  writeAtomic(file, encodePng(scale > 1 ? enlarge(image, scale) : image))
}

/** Pictures for judging a piece by eye: its layers in colour and where it moves. */
function saveProofs(work, shape, scene, quiet, frame, count) {
  const { width, height, pixels, palette, layers } = scene
  const grey = Array.from({ length: 256 }, (_, v) => [v, v, v])
  const map = motionMap(frame, count, pixels.length)
  const bright = Uint8Array.from(map, (v) => Math.min(255, Math.round(v * 400)))
  savePicture(path.join(work, `${shape}-motion.png`), scene, bright, new Palette(grey), 2)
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
  writeAtomic(
    path.join(work, `${shape}-layers.png`),
    encodePng(enlarge({ width, height, data }, 2)),
  )
}

/** Makes the video and the still of one shape. Nothing is saved when a check fails. */
export async function makeShape(context, painting, palette) {
  const { recipe, shape, work, outDir, log } = context
  const { scale } = SHAPES[shape]
  const scene = await buildScene(context, painting, palette)
  const count = recipe.seconds * recipe.fps
  const names = fileNames(recipe.id, shape)
  const cached = (draw) => {
    const done = new Map()
    return (n) => {
      if (!done.has(n)) done.set(n, draw(n, count))
      return done.get(n)
    }
  }
  const frame = cached(animate(scene))
  const quiet = cached(animate(scene, { overlays: false }))
  savePicture(path.join(work, `${shape}-art.png`), scene, scene.pixels, palette, 1)
  saveProofs(work, shape, scene, quiet, frame, count)

  const { problems, report } = checkLoop(scene, frame, quiet, count)
  const video = path.join(work, names.video)
  await encodeLoop(video, { ...scene, fps: recipe.fps, scale, count, frame })
  const seen = checkVideo(decodeLoop(video, { ...scene, fps: recipe.fps, count }), frame, palette)
  problems.push(...seen.problems)
  Object.assign(report, seen.report, {
    size: `${(fs.statSync(video).size / 1024 / 1024).toFixed(1)} MB`,
  })
  log(`  ${shape}: ${JSON.stringify(report)}`)
  if (problems.length) throw new Error(`${shape}: ${problems.join('; ')}`)
  fs.mkdirSync(outDir, { recursive: true })
  fs.copyFileSync(video, path.join(outDir, names.video))
  savePicture(path.join(outDir, names.still), scene, frame(0), palette, scale)
  return report
}

/** The registry entry. Paths are only right on this computer. */
export function toItem(recipe, palette, outDir) {
  const files = (shape) => {
    const { video, still } = fileNames(recipe.id, shape)
    return { video: path.join(outDir, video), still: path.join(outDir, still) }
  }
  const [wide, tall] = ['landscape', 'portrait'].map((s) => recipe.shapes[s] && files(s))
  const main = wide ?? tall
  const step = Math.floor(palette.size / 5)
  return {
    id: recipe.id,
    title: recipe.title,
    ...(recipe.personal ? { personal: true } : {}),
    author: recipe.author ?? 'MFrame',
    resolution: '1080p',
    category: recipe.category,
    tags: recipe.tags ?? ['Pixel Art', 'Live'],
    orientation: wide && tall ? 'universal' : wide ? 'landscape' : 'portrait',
    dimensions: recipe.dimensions ?? (wide ? '1920×1080' : '1080×2400'),
    url: main.still,
    video: main.video,
    ...(wide && tall ? { portraitVideo: tall.video } : {}),
    variants: { landscape: main.still, portrait: (tall ?? wide).still },
    palette: [0, 1, 2, 3, 4].map((i) => {
      const rgb = palette.rgb[Math.min(palette.size - 1, i * step + (step >> 1))]
      return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`
    }),
  }
}

export function saveItem(file, base, item) {
  const registry = readJson(file, { ...base, items: [] })
  const at = registry.items.findIndex((i) => i.id === item.id)
  if (at < 0) registry.items.push(item)
  else registry.items[at] = { ...registry.items[at], ...item }
  registry.updatedAt = new Date().toISOString()
  writeJson(file, registry)
}