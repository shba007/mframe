/** Pixel art of the wallpapers in a collection: stills of real pictures, and loops of stills. */
import fs from 'node:fs'
import path from 'node:path'
import { ASPECTS } from '../../src/utils/aspects.ts'
import {
  findVariation,
  isClosed,
  listCollections,
  originalOf,
  saveVariations,
  toVariation,
} from '../lib/collections.mjs'
import { createBackup, readJson, writeAtomic } from '../lib/files.mjs'
import { decodeImage } from '../lib/raster.mjs'
import { LOCAL_STORE_DIR, itemDir, originalFile, pixelWorkDir } from '../lib/store.mjs'
import { redrawPhoto } from './paint.mjs'
import { suggest } from './find.mjs'
import { animatePiece, drawPiece, saveStills } from './pipeline.mjs'
import { hasRecipe, isScene, loadRecipe, saveRecipe } from './recipe.mjs'
import { readStills } from './still.mjs'
import { PAINTED } from './views.mjs'

/** What a picture shows, and other settings that suit it, by item id. */
const SAVED = path.join(import.meta.dirname, 'stills.json')

/** Why an item cannot be converted, or nothing. */
export function whyNot(item) {
  if (isClosed(item.id, item.title, item.tags ?? [])) return 'NSFW'
  if (!originalOf(item)) return 'it has no real picture'
}

/**
 * The wallpapers meant by `collection:id`, or a whole `collection`.
 * @param refuse why one cannot be used, or nothing
 */
export function findJobs(args, refuse = whyNot, dir = LOCAL_STORE_DIR) {
  if (!args.length) throw new Error('say which, such as nature:alpine-valley-glow or nature')
  return args.flatMap((arg) => {
    const [name, id] = arg.split(':')
    const [{ file }] = listCollections(name, dir)
    const items = readJson(file).items.filter((i) => !id || i.id === id)
    if (!items.length) throw new Error(`${name} has no item "${id}"`)
    return items.flatMap((item) => {
      const reason = refuse(item)
      if (reason && id) throw new Error(`${arg} cannot be used: ${reason}`)
      if (reason) console.log(`${item.id}: skipped, ${reason}`)
      return reason ? [] : [{ item, collection: name, file }]
    })
  })
}

/** Adds your own picture to a collection. Its other shapes and versions are made afterwards. */
export function addPicture(arg, into, dir = LOCAL_STORE_DIR) {
  const from = path.resolve(arg)
  if (isClosed(from)) throw new Error(`${arg}: NSFW pictures are not converted`)
  if (!fs.existsSync(from)) throw new Error(`there is no picture ${from}`)
  if (!into) throw new Error('say which collection it belongs in, such as --into nature')
  const title = path.basename(from).replace(/\.\w+$/, '')
  const id = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
  const [{ file }] = listCollections(into, dir)
  if (readJson(file).items.some((i) => i.id === id))
    throw new Error(`${into} already has an item "${id}"; rename the picture`)
  const bytes = fs.readFileSync(from)
  const image = decodeImage(bytes)
  // The store keeps its own copy, so the picture may be moved afterwards.
  const url = originalFile(into, id, path.extname(from).slice(1).toLowerCase(), dir)
  writeAtomic(url, bytes)
  const own = toVariation('static', 'real', image, url, { origin: 'original' })
  return saveVariations(file, id, [own], { id, title, author: 'Own picture', tags: [] })
}

/**
 * Moves finished versions into the store. What was there goes to a dated backup.
 * @param old  versions that the new ones replace, also in other shapes
 * @param keep files that stay in use, by shape
 */
export function publish(versions, folder, sub, old = [], keep = {}, store = LOCAL_STORE_DIR) {
  const backup = createBackup(store, new Date(), 'pixel-art')
  const kept = new Set(Object.values(keep))
  const files = new Set(versions.flatMap((v) => [v.url, v.video]).filter((f) => f && !kept.has(f)))
  // All of them are ready before the first one is moved.
  for (const file of files) if (!fs.existsSync(file)) throw new Error(`${file} was not made`)
  const place = (file) => (files.has(file) ? path.join(folder, path.basename(file)) : file)
  const before = [...old.flatMap((v) => [v.url, v.video]), ...[...files].map(place)]
  for (const file of new Set(before)) if (file && !kept.has(file)) backup.move(sub, file)
  fs.mkdirSync(folder, { recursive: true })
  for (const file of files) fs.renameSync(file, place(file))
  return versions.map((v) => ({
    ...v,
    url: place(v.url),
    ...(v.video && { video: place(v.video) }),
  }))
}

/** One painted shape, to see a draft of it sooner, or nothing for all of them. */
export function onlyShape(shape, draft) {
  if (!shape) return
  if (!draft || !PAINTED[shape])
    throw new Error(`--shape goes with --draft, and is one of ${Object.keys(PAINTED).join(', ')}`)
  return [shape]
}

const isPixel = (motion) => (v) => v.style === 'pixel' && (!motion || v.motion === motion)

/** Draws the pixel art stills of a wallpaper that has a real picture. */
export async function makeStills(
  { item, collection, file },
  { draft, shape, server, log = console.log },
) {
  const reason = whyNot(item)
  if (reason) throw new Error(`it cannot be drawn: ${reason}`)
  const work = pixelWorkDir(item.id)
  const outDir = path.join(work, 'draft')
  const settings = readJson(SAVED, {})[item.id] ?? {}
  const context = { work, outDir, server, log }
  const shapes = onlyShape(shape, draft)
  const { pictures, own } = await redrawPhoto(item, collection, settings, context, shapes)
  const piece = drawPiece({ pictures, own, draw: settings.draw }, context)
  const aspects =
    shapes ?? ASPECTS.filter((aspect) => findVariation(item, 'static', 'real', aspect))
  const versions = saveStills(piece, aspects, context)
  if (draft) {
    if (collection !== 'people' && hasRecipe(item.id)) {
      const stills = Object.fromEntries(versions.map((v) => [v.aspect, v.url]))
      await animatePiece(piece, loadRecipe(item.id), { aspects, stills }, context)
    }
    return finishDraft(outDir, log)
  }
  // A loop of the old drawing would not begin with the new one.
  const old = item.variations.filter(isPixel())
  const saved = publish(versions, itemDir(collection, item.id), path.join(collection, item.id), old)
  saveVariations(file, item.id, saved, undefined, isPixel())
  return saved
}

/** Sets the saved pixel art of a wallpaper in motion, as its recipe says. */
export async function makeLive(
  { item, collection, file },
  { draft, shape, server, log = console.log },
) {
  if (isClosed(item.id, item.title, item.tags)) throw new Error('NSFW is skipped')
  if (collection === 'people') throw new Error('people are not set in motion')
  if (item.personal) throw new Error('it was restored from a recording; use tools/restore.mjs')
  const recipe = loadRecipe(item.id)
  if (isScene(recipe)) throw new Error(`it is a scene of its own; run "pixel.mjs ${item.id}"`)
  const work = pixelWorkDir(item.id)
  const outDir = path.join(work, 'draft')
  const context = { work, outDir, server, log }
  const { stills, aspects: all, ...piece } = readStills(item)
  if (shape && !(draft && all.includes(shape)))
    throw new Error(`--shape goes with --draft, and is one of ${all.join(', ')}`)
  const aspects = shape ? [shape] : all
  const versions = await animatePiece(piece, recipe, { aspects, stills }, context)
  if (draft) return finishDraft(outDir, log)
  const old = item.variations.filter(isPixel('live'))
  const folder = itemDir(collection, item.id)
  const saved = publish(versions, folder, path.join(collection, item.id), old, stills)
  // A photo goes on showing as the photo it is. Its drawn, moving version is there to choose.
  const photo =
    originalOf(item) && !item.variations.some((v) => v.motion === 'live' && v.style === 'real')
  const base = photo && !item.default ? { default: { motion: 'static', style: 'real' } } : undefined
  saveVariations(file, item.id, saved, base, isPixel('live'))
  return saved
}

/** Writes a first recipe for a still, from what can be found in it. */
export function suggestRecipe({ item, collection }, { log = console.log }) {
  if (collection === 'people') throw new Error('people are not set in motion')
  const { arts, palette } = readStills(item)
  const art = arts['16:9'] ?? Object.values(arts)[0]
  const { found, recipe } = suggest(item.id, collection, { ...art, palette })
  for (const [name, share] of Object.entries(found))
    log(`  ${name}: ${(share * 100).toFixed(1)}% of the picture`)
  if (!recipe.effects.length)
    return log('  nothing in it would move by itself, so it stays a still')
  log(`  saved ${saveRecipe(recipe)}`)
  log('  Now change the outlines and effects, and look at "live … --draft"')
}

function finishDraft(outDir, log) {
  log(`  look at it in ${outDir}`)
  return []
}