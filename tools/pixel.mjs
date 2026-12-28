#!/usr/bin/env node
/**
 * MFrame Pixel Art. The stages live in `tools/pixel/`, one recipe per piece in
 * `tools/pixel/recipes/`. RUNE_API_KEY comes from the environment or `.env`.
 *
 *   bun tools/pixel.mjs scene farmhouse-dusk
 *   bun tools/pixel.mjs still nature:neon-rain-alley
 *   bun tools/pixel.mjs live nature:neon-rain-alley
 */
import path from 'node:path'
import { parseArgs } from 'node:util'
import { isClosed, localCollection, saveVariations } from './lib/collections.mjs'
import { SERVER_OPTIONS, serverFrom } from './lib/image-server.mjs'
import { runJobs } from './lib/run.mjs'
import { itemDir, pixelWorkDir } from './lib/store.mjs'
import {
  addPicture,
  findJobs,
  makeLive,
  makeStills,
  onlyShape,
  publish,
  suggestRecipe,
} from './pixel/convert.mjs'
import { paintAround, paintMaster } from './pixel/paint.mjs'
import { animatePiece, describe, drawPiece } from './pixel/pipeline.mjs'
import { hasRecipe, isScene, listRecipes, loadRecipe } from './pixel/recipe.mjs'
import { PAINTED } from './pixel/views.mjs'

const HELP = `MFrame Pixel Art

  bun tools/pixel.mjs scene <recipe>...       A new moving scene, from its recipe
  bun tools/pixel.mjs still <which>...        Pixel art of wallpapers that have a real picture
  bun tools/pixel.mjs suggest <which>...      A first recipe for what could move in that pixel art
  bun tools/pixel.mjs live <which>...         Sets that pixel art in motion, as its recipe says
  bun tools/pixel.mjs add <picture>... --into <collection>
                                              Adds your own picture

<which> is a wallpaper, such as nature:neon-rain-alley, or a whole collection, such as nature.

  --draft             Look first: everything stays in store/_work/pixel/<id>/draft/
  --shape <16:9>      With --draft: only this shape, still and moving, to see it sooner
  --api-base <url>    (default: OUTPAINT_API_BASE in .env)
  --timeout-ms <n>    Longest wait for one picture (default: 600000)

People are never repainted and never move. NSFW is skipped.
`

/** A scene that is painted for its recipe. */
async function makeScene(id, { draft, shape, server }) {
  const recipe = loadRecipe(id)
  if (!isScene(recipe)) throw new Error('its recipe moves a wallpaper; use "live"')
  const work = pixelWorkDir(id)
  const context = { work, outDir: path.join(work, 'draft'), server, log: console.log }
  const shapes = onlyShape(shape, draft)
  const master = await paintMaster(recipe, context)
  const pictures = await paintAround(master, recipe, context, shapes)
  const piece = drawPiece({ pictures, own: PAINTED['16:9'], draw: recipe.draw }, context)
  const versions = await animatePiece(piece, recipe, { aspects: shapes }, context)
  if (draft) return console.log(`  look at it in ${context.outDir}`)
  const saved = publish(versions, itemDir(recipe.collection, id), path.join(recipe.collection, id))
  const file = localCollection(recipe.collection)
  saveVariations(file, id, saved, describe(recipe, piece.palette))
  console.log(`  saved in ${file}`)
}

/** Why a wallpaper is not set in motion, or nothing. */
function staysStill(item) {
  if (isClosed(item.id, item.title, item.tags)) return 'NSFW'
  if (item.personal) return 'it was restored from a recording'
  if (!hasRecipe(item.id)) return 'it has no recipe; "suggest" makes a first one'
  if (isScene(loadRecipe(item.id))) return 'it is a scene of its own; use "scene"'
}

const COMMANDS = {
  scene: (ids, options) => ids.map((id) => [id, () => makeScene(id, options)]),
  still: (which, options) =>
    findJobs(which).map((job) => [
      job.item.id,
      async () => {
        await makeStills(job, options)
        // The old loops went with the old drawing.
        if (!options.draft && hasRecipe(job.item.id)) {
          const [again] = findJobs([`${job.collection}:${job.item.id}`])
          await makeLive(again, options).catch((cause) => {
            throw new Error(`the stills are saved, but not their loops: ${cause.message}`, {
              cause,
            })
          })
        }
      },
    ]),
  suggest: (which, options) =>
    findJobs(which).map((job) => [job.item.id, () => suggestRecipe(job, options)]),
  live: (which, options) =>
    findJobs(which, staysStill).map((job) => [job.item.id, () => makeLive(job, options)]),
  add: (files, { into }) => files.map((file) => [file, () => addPicture(file, into)]),
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      into: { type: 'string' },
      draft: { type: 'boolean' },
      shape: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      ...SERVER_OPTIONS,
    },
  })
  const [command, ...which] = positionals
  if (values.help || !command) return console.log(`${HELP}\nRecipes: ${listRecipes().join(', ')}`)
  if (!COMMANDS[command])
    throw new Error(`there is no command "${command}", only ${Object.keys(COMMANDS).join(', ')}`)
  if (!which.length) throw new Error(`say what to ${command}; see --help`)
  const { draft, into, shape } = values
  const options = { draft, into, shape, server: serverFrom(values) }
  const jobs = COMMANDS[command](which, options)
  const failed = await runJobs(jobs, options)
  if (failed.length)
    throw new Error(`${failed.length} of ${jobs.length} not made: ${failed.join(', ')}`)
}

main().catch((err) => {
  console.error(`\nPixel art pipeline failed: ${err.message}`)
  process.exitCode = 1
})