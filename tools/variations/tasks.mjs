/** What an item still lacks, and how each missing version is made. */
import fs from 'node:fs'
import { ASPECTS } from '../../src/utils/aspects.ts'
import {
  findVariation,
  isClosed,
  originalOf,
  saveVariations,
  toVariation,
} from '../lib/collections.mjs'
import { writeAtomic } from '../lib/files.mjs'
import { paintCanvas } from '../lib/image-server.mjs'
import { decodeImage, encodeJpeg, resizeImage } from '../lib/raster.mjs'
import { versionFile } from '../lib/store.mjs'
import { bestTrim, compareOriginal, cropImage, planTrim } from '../lib/trim.mjs'
import { outpaint } from '../outpaint/pipeline.mjs'
import { planLayout, sceneFor } from '../outpaint/plan.mjs'
import { makeLive, makeStills } from '../pixel/convert.mjs'
import { hasRecipe } from '../pixel/recipe.mjs'
import { GROWS_FROM, PAINTED } from '../pixel/views.mjs'

export const KINDS = {
  outpaint: 'Real stills in the shapes that need new picture around the original (image model)',
  trim: 'Real stills in between, cut from a larger version without touching the original',
  pixel: 'Pixel art stills of every real shape',
  live: 'Loops of the pixel art stills, for wallpapers that have a recipe',
}

/** @returns {{ tasks: { kind: string, aspect: string }[], never: string[] }} */
export function listTasks(item) {
  const tasks = []
  const never = []
  if (isClosed(item.id, item.title, item.tags ?? [])) return { tasks, never: ['NSFW'] }
  const has = (motion, style, aspect) => Boolean(findVariation(item, motion, style, aspect))
  const own = originalOf(item)
  if (!own) {
    never.push('a real picture: it was drawn as pixel art')
    never.push('more shapes here: its recipe makes them')
    return { tasks, never }
  }
  const real = new Set(ASPECTS.filter((a) => has('static', 'real', a)))
  // From a wide original, 4:3 and what lies between would otherwise come out tiny.
  const needed = (aspect) => aspect !== '4:3' || !planTrim(own, PAINTED['16:9'], aspect)
  const cutFrom = new Set(
    Object.keys(PAINTED).filter(
      (a) => findVariation(item, 'static', 'real', a)?.origin === 'outpaint',
    ),
  )
  for (const aspect of Object.keys(PAINTED))
    if (!real.has(aspect) && needed(aspect)) {
      cutFrom.add(aspect)
      tasks.push({ kind: 'outpaint', aspect })
      real.add(aspect)
    }
  for (const aspect of ASPECTS) {
    if (real.has(aspect)) continue
    const sources = [...cutFrom].map((a) => PAINTED[a])
    if (bestTrim(own, sources, aspect)) {
      tasks.push({ kind: 'trim', aspect })
      real.add(aspect)
    } else never.push(`${aspect}: it would cut the original or come out too small`)
  }
  const moves = hasRecipe(item.id)
  // One new shape means a new drawing, and a new drawing needs new loops.
  const redraw = ASPECTS.some((a) => real.has(a) && !has('static', 'pixel', a))
  for (const aspect of ASPECTS) {
    if (!real.has(aspect)) continue
    if (redraw) tasks.push({ kind: 'pixel', aspect })
    if (moves && (redraw || !has('live', 'pixel', aspect))) tasks.push({ kind: 'live', aspect })
  }
  const live = item.variations.filter((v) => v.motion === 'live' && v.style === 'real')
  if (live.length) never.push(`live and real in other shapes: the clip is ${live[0].aspect}`)
  else never.push('live and real: there is no clip, and a still is never moved around')
  if (!moves) never.push('live pixel art: that needs a recipe, see "pixel.mjs suggest"')
  return { tasks, never }
}

const load = (file) => decodeImage(fs.readFileSync(file))

async function makePainted({ name }, item, { aspect }, { server, log, paint }) {
  // The widest and tallest shapes grow from the one before them, which leaves far less to
  // invent at once. All are centred, so the original ends up in the same place either way.
  const step = GROWS_FROM[aspect]
  const before = step && findVariation(item, 'static', 'real', step)
  const base = before?.origin === 'outpaint' ? before : originalOf(item)
  const original = load(base.url)
  const plan = planLayout(original, PAINTED[aspect])
  const started = Date.now()
  const png = await outpaint(original, plan, {
    paint: paint ?? ((job) => paintCanvas(server, job)),
    attempts: 3,
    scene: sceneFor(item, plan.axis === 'x' ? 'landscape' : 'portrait'),
    log,
  })
  const url = versionFile(name, item.id, { motion: 'static', style: 'real', aspect }, 'png')
  writeAtomic(url, png)
  log(`  ${aspect}: painted in ${Math.round((Date.now() - started) / 1000)} s`)
  return [toVariation('static', 'real', plan.target, url, { origin: 'outpaint' })]
}

function makeTrim({ name }, item, { aspect }, { log }) {
  const own = originalOf(item)
  const sources = Object.keys(PAINTED).map((a) => findVariation(item, 'static', 'real', a))
  const best = bestTrim(
    own,
    // Only pictures that the outpaint tool laid out; an original is never cut.
    sources.filter((v) => v?.origin === 'outpaint'),
    aspect,
  )
  if (!best) throw new Error('the larger version it is cut from is missing')
  const { cut, source } = best
  const jpeg = encodeJpeg(cropImage(load(source.url), cut))
  const picture = decodeImage(jpeg)
  const original = resizeImage(load(own.url), cut.box.width, cut.box.height)
  const off = compareOriginal(picture, original, cut.box)
  if (off > 3) throw new Error(`the original changed by ${off.toFixed(1)} of 255`)
  const url = versionFile(name, item.id, { motion: 'static', style: 'real', aspect }, 'jpg')
  writeAtomic(url, jpeg)
  log(`  ${aspect}: ${cut.width}×${cut.height} from ${source.aspect}`)
  return [{ ...toVariation('static', 'real', cut, url, { origin: 'trim' }), aspect }]
}

/** Makes one batch of tasks of the same kind and saves it in the collection. */
export async function makeTask(place, item, batch, context) {
  const [task] = batch
  // All shapes of a piece share their colours, so they are always drawn together.
  const job = { item, collection: place.name, file: place.file }
  if (task.kind === 'pixel') return makeStills(job, context)
  if (task.kind === 'live') return makeLive(job, context)
  const make = { outpaint: makePainted, trim: makeTrim }[task.kind]
  const made = await make(place, item, task, context)
  saveVariations(place.file, item.id, made)
  return made
}