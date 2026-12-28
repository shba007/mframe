/**
 * The pictures behind a piece, one per painted shape. All are kept in `store/_work/pixel/`,
 * named after what they were made from, so only what changed is painted again.
 */
import fs from 'node:fs'
import path from 'node:path'
import { findVariation, originalOf } from '../lib/collections.mjs'
import { sha256, writeAtomic } from '../lib/files.mjs'
import { paintCanvas, paintModel, paintScene } from '../lib/image-server.mjs'
import { decodeImage, encodePng, resizeImage } from '../lib/raster.mjs'
import { outpaint } from '../outpaint/pipeline.mjs'
import { planLayout, sceneFor } from '../outpaint/plan.mjs'
import { carryCore, placeOf } from './core.mjs'
import { DEFAULTS, matchColors } from './draw.mjs'
import { STYLE, drawnAs } from './recipe.mjs'
import { checkDrawn } from './verify.mjs'
import { GROWS_FROM, PAINTED } from './views.mjs'

const key = (value) => sha256(JSON.stringify(value)).slice(0, 10)
const up = (v) => Math.ceil(v / 32) * 32
const load = (file) => decodeImage(fs.readFileSync(file))

async function kept(work, name, from, log, make) {
  const file = path.join(work, `${name}-${key([paintModel(), ...from])}.png`)
  if (!fs.existsSync(file)) {
    const started = Date.now()
    writeAtomic(file, await make())
    log(`  ${name}: painted in ${Math.round((Date.now() - started) / 1000)} s`)
  }
  return file
}

/**
 * Repaints a picture with finer, drawn detail. Nothing may move: the colours and the light
 * come from the picture itself. `scene` says that the picture is no photo.
 * `blur` first takes out detail that should not come back, and is the width in pixels it is made
 * small to. `plain` is for pictures without nature. `colors` is a picture whose colours and light
 * count instead.
 */
export async function redraw(
  image,
  { prompt = '', blur, seed = 7, plain, light = {}, contrast = DEFAULTS.contrast, scene },
  context,
  name,
  colors = image,
) {
  const { work, server, log } = context
  const { width, height } = image
  const [W, H] = [up(width), up(height)]
  const text = drawnAs(prompt, plain)
  const from = [sha256(encodePng(image)), text, blur ?? 0, seed]
  const file = await kept(work, name, from, log, () => {
    const small = blur ? resizeImage(image, blur, Math.round((blur * height) / width)) : image
    const png = encodePng(resizeImage(small, W, H))
    return paintCanvas(server, { png, prompt: text, size: `${W}x${H}`, seed })
  })
  const painted = resizeImage(load(file), width, height)
  if (!scene) {
    const { clumps, problems } = checkDrawn(painted, image)
    if (problems.length) log(`  look at ${name}: ${problems.join('; ')} (clumps ${clumps})`)
  }
  return matchColors(painted, colors, { width, height }, { ...light, contrast })
}

/** The scene of a recipe: painted from its text, and repainted finer when it asks for that. */
export async function paintMaster(recipe, context) {
  const { work, server, log } = context
  const { width, height } = PAINTED['16:9']
  const { prompt, seed = recipe.seed, style = STYLE } = recipe.paint
  const job = { prompt: `${prompt} ${style}`, size: `${up(width)}x${up(height)}`, seed }
  const file = await kept(work, 'painting', [job], log, () => paintScene(server, job))
  const first = resizeImage(load(file), width, height)
  return recipe.redraw ? redraw(first, { ...recipe.redraw, scene: true }, context, 'redraw') : first
}

/** Every painted shape of a recipe's scene. The scene itself is in all of them, unchanged. */
export async function paintAround(master, recipe, context, shapes) {
  const { work, server, log } = context
  const pictures = { '16:9': master }
  for (const aspect of Object.keys(PAINTED)) {
    if (pictures[aspect] || (shapes && !shapes.includes(aspect))) continue
    const inside = pictures[GROWS_FROM[aspect] ?? '16:9']
    const plan = planLayout(inside, PAINTED[aspect])
    const scene = sceneFor({ scene: recipe.around }, plan.axis === 'x' ? 'landscape' : 'portrait')
    const seed = recipe.aroundSeed ?? 42
    const from = [sha256(encodePng(inside)), PAINTED[aspect], scene, seed]
    const name = `around-${aspect.replace(':', 'x')}`
    const file = await kept(work, name, from, log, () =>
      outpaint(inside, plan, {
        paint: (job) => paintCanvas(server, job),
        attempts: 3,
        seed,
        scene,
        log,
      }),
    )
    pictures[aspect] = load(file)
  }
  return pictures
}

/**
 * The painted shapes of a photo, redrawn. Pictures of people are never given to the model:
 * they are only put on the art grid, so faces stay as they are.
 */
export async function redrawPhoto(item, collection, settings, context, shapes) {
  const pictures = {}
  const size = originalOf(item)
  let core
  for (const aspect of shapes ?? Object.keys(PAINTED)) {
    const real = findVariation(item, 'static', 'real', aspect)
    if (!real) continue
    const { width, height } = PAINTED[aspect]
    const image = resizeImage(load(real.url), width, height)
    // Settings for one shape count more than those for all.
    const own = { ...settings, ...settings.shapes?.[aspect] }
    const untouched = collection === 'people' || own.redraw === false
    if (untouched) {
      pictures[aspect] = image
      continue
    }
    const place = core && placeOf(size, PAINTED['16:9'], PAINTED[aspect])
    const put = place && carryCore(image, core, place, GROWS_FROM[aspect] === '16:9')
    const name = `redraw-${aspect.replace(':', 'x')}`
    // Made much smaller the pixels of the wide drawing would be mush. That shape keeps its own
    // drawing, in the colours of the wide one. So does a shape with `join: false`, for smooth
    // things that the edge of the wide picture goes through: there any join would show.
    const small = put && (place.scale <= 0.9 || own.join === false)
    if (small) own.light = { match: 0.85, ...own.light }
    const drawn = await redraw(image, own, context, name, small ? put(image, 240) : image)
    // Each shape is drawn from its photo: given one that is partly drawn, the model leaves the
    // rest a photo. Then the wide drawing takes its place in it.
    pictures[aspect] = put && !small ? put(drawn) : drawn
    if (aspect === '16:9') core = { photo: image, drawn }
  }
  if (!shapes && !pictures['16:9'] && !pictures['9:20'])
    throw new Error('it lacks its real 16:9 and 9:20')
  return { pictures, own: { width: size.width, height: size.height } }
}