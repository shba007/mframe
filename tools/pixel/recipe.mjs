/** Reads a recipe: everything about one piece. A new wallpaper is a new recipe, not new code. */
import fs from 'node:fs'
import path from 'node:path'
import { isClosed } from '../lib/collections.mjs'
import { readJson, writeJson } from '../lib/files.mjs'
import { EFFECTS, SETTINGS } from './effects/index.mjs'
import { FIND } from './find.mjs'

const RECIPES = path.join(import.meta.dirname, 'recipes')

/** How a scene is drawn. The model paints it, and `draw.mjs` puts it on the art grid. */
export const STYLE =
  'Very fine, highly detailed pixel art, about 640 pixels tall: tiny square pixels, rich small texture in leaves, grass, stone, bark and water, soft natural light, gentle low contrast, many close muted tones, broad skies in a few soft flat bands with ragged edges. No outlines, no comic look, no people, no text, no border.'

const DRAWN =
  'Turn this picture into hand-drawn, finely detailed pixel art, about 540 pixels tall, made of small square pixels.'
const KEEP =
  'Keep the same view, everything in the same place and size, the same time of day and the same muted natural colours.'
const ARTIST = 'Draw it like a patient pixel artist, not like a photo.'
const CALM =
  'Large plain areas stay plain and calm, in many soft close tones with ragged stepped edges.'
const NATURE =
  'Leaves are drawn as many small clumps with a leafy shape, each with a light top, two or three middle tones and a dark underside. Trunks and other hard things have small clear strokes along their form.'
const SHADE =
  'Shade turns deep blue-green and is never black, light turns a little warm. Clear silhouettes in front, each distance paler.'
const PLAIN_SHADE = 'Shade and light keep the colours they have in the picture.'
const LIGHT =
  'Soft natural light, gentle contrast, not bright, not a cartoon. No photo grain, no blur, no outlines, no text, no border, no people.'

/**
 * What the model is asked to make of a picture. Asked to "redraw" one it only sharpens it, and
 * whatever is named here it also paints, so this only names what any picture may have. Told to
 * add nothing, it keeps to the photo and draws no leaves.
 */
export const drawnAs = (prompt, plain) =>
  [DRAWN, prompt, KEEP, ARTIST, plain ? '' : NATURE, CALM, plain ? PLAIN_SHADE : SHADE, LIGHT]
    .filter(Boolean)
    .join(' ')

const fail = (id, problem) => {
  throw new Error(`Recipe "${id}": ${problem}`)
}

const RECIPE =
  'id title author collection tags personal seed seconds fps wind paint redraw around aroundSeed draw layers effects'
const LAYER =
  'box point polygon layer find minus parts grow shrink within without notColors reachColors seeThrough flat fade pale'

/** Says what a word that is not known was probably meant to be. */
function checkWords(id, where, given, known) {
  const words = known.split(' ')
  for (const word of Object.keys(given)) {
    if (words.includes(word)) continue
    const like = words.find((w) => w.startsWith(word.slice(0, 3)) || word.startsWith(w))
    fail(
      id,
      `${where} has "${word}", which means nothing${like ? `; did you mean "${like}"?` : ''}`,
    )
  }
}

const isPlace = (p, size) => Array.isArray(p) && p.length === size && p.every(Number.isFinite)

function checkLayer(id, name, spec, before) {
  checkWords(id, `the layer "${name}"`, spec, LAYER)
  for (const part of spec.parts ?? [spec]) {
    const { box, point, polygon, layer, find } = part
    if (!box && !point && !polygon && !layer && !find)
      fail(id, `the layer "${name}" needs a box, point, polygon, layer or find`)
    if ((box && !isPlace(box, 4)) || (point && !isPlace(point, 2)))
      fail(id, `the layer "${name}" has a place that is not a list of numbers`)
    if (find && !FIND[find])
      fail(id, `the layer "${name}" cannot find "${find}", only ${Object.keys(FIND).join(', ')}`)
  }
  for (const outline of [spec.within, ...(spec.parts ?? [spec]).map((p) => p.polygon)])
    if (outline && (outline.length < 3 || !outline.every((p) => isPlace(p, 2))))
      fail(id, `the layer "${name}" needs outlines of at least three [x, y]`)
  const used = [
    ...(spec.parts ?? [spec]).map((p) => p.layer),
    spec.seeThrough,
    ...(spec.without ?? []),
  ]
  for (const other of used)
    if (other && !before.includes(other))
      fail(id, `the layer "${name}" uses "${other}", which must come before it`)
}

/**
 * A recipe with `paint` is a scene of its own. One without sets the pixel art still of the
 * wallpaper with the same id in motion.
 */
export function checkRecipe(recipe, id = recipe.id) {
  if (!/^[a-z0-9-]+$/.test(recipe.id ?? ''))
    fail(id, 'needs an "id" of small letters, digits and -')
  if (recipe.id !== id) fail(id, `its "id" is "${recipe.id}", but must match the file name`)
  if (!recipe.collection) fail(id, 'needs a "collection"')
  if (isClosed(recipe.id, recipe.title, recipe.collection, recipe.tags)) fail(id, 'NSFW is skipped')
  checkWords(id, 'it', recipe, RECIPE)
  if (recipe.paint && !recipe.paint.prompt) fail(id, 'needs a "prompt" in "paint"')
  if (recipe.paint && !recipe.title) fail(id, 'needs a "title"')
  const { seconds = 8, fps = 12, layers = {}, effects = [] } = recipe
  if (!Number.isInteger(seconds * fps) || !(seconds > 0)) fail(id, 'needs whole pictures per loop')
  if (!recipe.paint && !effects.length) fail(id, 'needs "paint", or "effects" for a still')
  const names = Object.keys(layers)
  names.forEach((name, i) => checkLayer(id, name, layers[name], names.slice(0, i)))
  for (const effect of effects) {
    const { type, name: _, layer, ...settings } = effect
    if (!EFFECTS[type]) fail(id, `unknown effect "${type}"`)
    checkWords(id, `the effect "${type}"`, settings, SETTINGS[type])
    for (const used of [layer, typeof settings.from === 'string' && settings.from, settings.only])
      if (used && !layers[used]) fail(id, `${type} uses the unknown layer "${used}"`)
    if (!layer && !['particles', 'smoke', 'precipitation'].includes(type))
      fail(id, `${type} needs a "layer"`)
  }
  return { seconds, fps, seed: 1, ...recipe, layers, effects }
}

export const isScene = (recipe) => Boolean(recipe.paint)
export const hasRecipe = (id) => fs.existsSync(path.join(RECIPES, `${id}.json`))

export function loadRecipe(id) {
  const file = path.join(RECIPES, `${id}.json`)
  if (!fs.existsSync(file)) throw new Error(`There is no recipe ${file}`)
  return checkRecipe(readJson(file), id)
}

/** Saves a first guess. A recipe that is there already is never replaced. */
export function saveRecipe(recipe) {
  if (hasRecipe(recipe.id))
    throw new Error(`there is a recipe "${recipe.id}" already; change that one`)
  const file = path.join(RECIPES, `${recipe.id}.json`)
  writeJson(file, recipe)
  return file
}

export const listRecipes = () =>
  fs
    .readdirSync(RECIPES)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .toSorted()