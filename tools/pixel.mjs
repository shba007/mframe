#!/usr/bin/env node
/**
 * MFrame Live Pixel Art. The stages live in `tools/pixel/`, one recipe per piece in
 * `tools/pixel/recipes/`. RUNE_API_KEY comes from the environment or `.env`.
 *
 *   bun tools/pixel.mjs farmhouse-dusk
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { lockStore, readJson } from './lib/files.mjs'
import { LOCAL_STORE_DIR, ROOT } from './lib/registry.mjs'
import { choosePalette, loadPainting, makeShape, saveItem, toItem } from './pixel/pipeline.mjs'
import { listRecipes, loadRecipe } from './pixel/recipe.mjs'

const HELP = `MFrame Live Pixel Art

Makes a moving pixel art wallpaper from a recipe in tools/pixel/recipes/.

  bun tools/pixel.mjs <recipe>...

  --all               Every recipe
  --only <shape>      Only landscape or portrait; the registry is left alone
  --draft             Look at it first: everything stays in store/pixel/.work/
  --api-base <url>    (default: http://127.0.0.1:8081/v1)
  --timeout-ms <n>    Longest wait for the image server (default: 600000)
`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: 'boolean' },
      only: { type: 'string' },
      draft: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      'api-base': { type: 'string', default: 'http://127.0.0.1:8081/v1' },
      'timeout-ms': { type: 'string', default: '600000' },
    },
  })
  const ids = values.all ? listRecipes() : positionals
  if (values.help || !ids.length)
    return console.log(`${HELP}\nRecipes: ${listRecipes().join(', ') || 'none yet'}`)
  const recipes = ids.map(loadRecipe)
  const server = {
    apiBase: values['api-base'],
    apiKey: process.env.RUNE_API_KEY || '',
    timeoutMs: Number(values['timeout-ms']),
  }
  const folder = path.join(LOCAL_STORE_DIR, 'pixel')
  const unlock = lockStore(LOCAL_STORE_DIR)
  try {
    for (const recipe of recipes) {
      console.log(`\n${recipe.id}: "${recipe.title}"`)
      const work = path.join(folder, '.work', recipe.id)
      fs.mkdirSync(work, { recursive: true })
      const outDir = values.draft ? path.join(work, 'draft') : folder
      const shapes = Object.keys(recipe.shapes)
      const context = { recipe, work, outDir, server, log: console.log }
      // All paintings first: the shapes share their colours.
      const paintings = {}
      for (const shape of shapes) paintings[shape] = await loadPainting({ ...context, shape })
      const palette = choosePalette(recipe, Object.values(paintings))
      for (const shape of shapes)
        if (!values.only || values.only === shape)
          await makeShape({ ...context, shape }, paintings[shape], palette)
      if (values.draft || values.only) continue
      const { items: _, ...base } = readJson(path.join(ROOT, 'public', 'store', 'pixel.json'))
      const file = path.join(LOCAL_STORE_DIR, 'pixel-local.json')
      saveItem(file, base, toItem(recipe, palette, folder))
      console.log(`  saved in ${file}`)
    }
  } finally {
    unlock()
  }
}

main().catch((err) => {
  console.error(`\nPixel art pipeline failed: ${err.message}`)
  process.exitCode = 1
})