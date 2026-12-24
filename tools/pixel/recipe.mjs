/** Reads a recipe: everything about one piece. A new wallpaper is a new recipe, not new code. */
import fs from 'node:fs'
import path from 'node:path'
import { EFFECTS } from './effects/index.mjs'

export const RECIPES = path.join(import.meta.dirname, 'recipes')

// The art grid times the scale is the screen size, so every art pixel is the same square.
export const SHAPES = {
  landscape: { width: 640, height: 360, scale: 3 },
  portrait: { width: 360, height: 800, scale: 3 },
}

export const STYLE =
  'High-detail hand-placed pixel art in the manner of a modern 16-bit landscape study, realistic light and perspective, limited palette of about 40 muted colours, light and shade in flat stepped bands, crisp pixel clusters, no blur, no gradients, no text, no people, no signature, no border.'

const fail = (id, problem) => {
  throw new Error(`Recipe "${id}": ${problem}`)
}

export function checkRecipe(recipe, id = recipe.id) {
  if (!/^[a-z0-9-]+$/.test(recipe.id ?? ''))
    fail(id, 'needs an "id" of small letters, digits and -')
  if (recipe.id !== id) fail(id, `its "id" is "${recipe.id}", but must match the file name`)
  for (const key of ['title', 'category']) if (!recipe[key]) fail(id, `needs a "${key}"`)
  const { colors = 64, seconds = 8, fps = 12 } = recipe
  if (!(colors >= 8 && colors <= 256)) fail(id, '"colors" must be from 8 to 256')
  if (!Number.isInteger(seconds * fps) || seconds <= 0) fail(id, 'needs whole frames per loop')
  const shapes = Object.keys(recipe.shapes ?? {})
  if (!shapes.length) fail(id, 'needs "shapes"')
  for (const shape of shapes) {
    if (!SHAPES[shape]) fail(id, `unknown shape "${shape}"`)
    const { prompt, layers = {}, effects = [] } = recipe.shapes[shape]
    if (!prompt) fail(id, `${shape} needs a "prompt"`)
    for (const [name, layer] of Object.entries(layers)) {
      const parts = layer.parts ?? [layer]
      if (!parts.every((p) => p.box || p.point || p.polygon || p.layer))
        fail(id, `the layer "${name}" needs a box, point, polygon or layer`)
    }
    for (const { type, layer } of effects) {
      if (!EFFECTS[type]) fail(id, `unknown effect "${type}"`)
      if (layer && !layers[layer]) fail(id, `${type} uses the unknown layer "${layer}"`)
    }
  }
  return { colors, seconds, fps, seed: 1, ...recipe }
}

export function loadRecipe(id) {
  const file = path.join(RECIPES, `${id}.json`)
  if (!fs.existsSync(file)) throw new Error(`There is no recipe ${file}`)
  return checkRecipe(JSON.parse(fs.readFileSync(file, 'utf8')), id)
}

export const listRecipes = () =>
  fs
    .readdirSync(RECIPES)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .toSorted()