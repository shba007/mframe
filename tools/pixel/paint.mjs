/**
 * The pictures behind a piece, one per painted shape. All are kept in `store/_work/pixel/`,
 * named after what they were made from, so only what changed is painted again.
 */
import fs from 'node:fs'
import path from 'node:path'
import { findVariation, originalOf } from '../lib/collections.mjs'
import { sha256, writeAtomic } from '../lib/files.mjs'
import { MODEL, paintCanvas, paintScene } from '../lib/image-server.mjs'
import { decodeImage, encodePng, resizeImage } from '../lib/raster.mjs'
import { outpaint } from '../outpaint/pipeline.mjs'
import { planLayout, sceneFor } from '../outpaint/plan.mjs'
import { matchColors } from './draw.mjs'
import { PLAIN_STYLE, STYLE } from './recipe.mjs'
import { GROWS_FROM, PAINTED } from './views.mjs'

const key = (value) => sha256(JSON.stringify(value)).slice(0, 10)
const up = (v) => Math.ceil(v / 32) * 32
const load = (file) => decodeImage(fs.readFileSync(file))

async function kept(work, name, from, log, make) {
  const file = path.join(work, `${name}-${key([MODEL, ...from])}.png`)
  if (!fs.existsSync(file)) {
    const started = Date.now()
    writeAtomic(file, await make())
    log(`  ${name}: painted in ${Math.round((Date.now() - started) / 1000)} s`)
  }
  return file
}

/**
 * Repaints a picture with finer, drawn detail. Nothing may move: the colours and the light
 * come from the picture itself. `blur` first takes out detail that should not come back, and
 * is the width in pixels it is made small to. `plain` is for pictures without nature.
 */
export async function redraw(
  image,
  { prompt = '', blur, seed = 7, contrast, plain },
  context,
  name,
) {
  const { work, server, log } = context
  const { width, height } = image
  const [W, H] = [up(width), up(height)]
  const text = [
    blur ? 'This picture is blurred. Paint it sharp and finely detailed.' : 'Redraw this picture.',
    prompt,
    'Every shape keeps its exact place, size, colour and brightness. Add nothing, remove nothing.',
    plain ? PLAIN_STYLE : STYLE,
  ].join(' ')
  const from = [sha256(encodePng(image)), text, blur ?? 0, seed]
  const file = await kept(work, name, from, log, () => {
    const small = blur ? resizeImage(image, blur, Math.round((blur * height) / width)) : image
    const png = encodePng(resizeImage(small, W, H))
    return paintCanvas(server, { png, prompt: text, size: `${W}x${H}`, seed })
  })
  return matchColors(resizeImage(load(file), width, height), image, { width, height }, contrast)
}

/** The scene of a recipe: painted from its text, and repainted finer when it asks for that. */
export async function paintMaster(recipe, context) {
  const { work, server, log } = context
  const { width, height } = PAINTED['16:9']
  const { prompt, seed = recipe.seed, style = STYLE } = recipe.paint
  const job = { prompt: `${prompt} ${style}`, size: `${up(width)}x${up(height)}`, seed }
  const file = await kept(work, 'painting', [job], log, () => paintScene(server, job))
  const first = resizeImage(load(file), width, height)
  return recipe.redraw ? redraw(first, recipe.redraw, context, 'redraw') : first
}

/** Every painted shape of a recipe's scene. The scene itself is in all of them, unchanged. */
export async function paintAround(master, recipe, context) {
  const { work, server, log } = context
  const pictures = { '16:9': master }
  for (const aspect of Object.keys(PAINTED)) {
    if (pictures[aspect]) continue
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
export async function redrawPhoto(item, collection, settings, context) {
  const pictures = {}
  for (const aspect of Object.keys(PAINTED)) {
    const real = findVariation(item, 'static', 'real', aspect)
    if (!real) continue
    const { width, height } = PAINTED[aspect]
    const image = resizeImage(load(real.url), width, height)
    // Settings for one shape count more than those for all.
    const own = { ...settings, ...settings.shapes?.[aspect] }
    const untouched = collection === 'people' || own.redraw === false
    pictures[aspect] = untouched
      ? image
      : await redraw(image, own, context, `redraw-${aspect.replace(':', 'x')}`)
  }
  if (!pictures['16:9'] && !pictures['9:20']) throw new Error('it lacks its real 16:9 and 9:20')
  const { width, height } = originalOf(item)
  return { pictures, own: { width, height } }
}