#!/usr/bin/env node
/**
 * MFrame Restore. Turns a screen recording of pixel art into a clean live wallpaper for the
 * user's own devices. The recipe, the art and the result all stay in `store/`, which git
 * ignores, and the item is marked `personal`.
 *
 *   bun tools/restore.mjs store/pixel/personal/<id>.json
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { lockStore, readJson, sha256, writeAtomic } from './lib/files.mjs'
import { MODEL, paintCanvas } from './lib/image-server.mjs'
import { decodeImage, encodePng } from './lib/raster.mjs'
import { LOCAL_STORE_DIR, ROOT } from './lib/registry.mjs'
import { decodeLoop, encodeLoop, enlarge } from './pixel/encode.mjs'
import { checkUntouched, drawCanvas, extend, planCanvas } from './pixel/extend.mjs'
import { buildPalette } from './pixel/palette.mjs'
import { fileNames, saveItem, toItem } from './pixel/pipeline.mjs'
import { readRecording, restore } from './pixel/restore.mjs'
import { checkClose } from './pixel/verify.mjs'

const HELP = `MFrame Restore

Cleans up a screen recording of pixel art and carries it on to fill the screen.

  bun tools/restore.mjs <recipe.json>

  --draft             Everything stays in store/pixel/.work/
  --api-base <url>    (default: http://127.0.0.1:8081/v1)
  --timeout-ms <n>    Longest wait for the image server (default: 900000)
`

/** The clean art, kept in the work folder because finding it takes half a minute. */
function loadClip(recipe, work, log) {
  const file = path.resolve(ROOT, recipe.recording)
  const code = fs.readFileSync(path.join(ROOT, 'tools/pixel/restore.mjs'))
  const key = sha256(Buffer.concat([fs.readFileSync(file), code])).slice(0, 10)
  const cache = path.join(work, `clip-${key}`)
  if (!fs.existsSync(`${cache}.json`)) {
    log('  restoring the recording…')
    const { frames, usual, grid, ...clip } = restore(readRecording(file))
    writeAtomic(`${cache}.rgb`, Buffer.concat([usual, ...frames]))
    writeAtomic(`${cache}.json`, JSON.stringify({ ...clip, grid, count: frames.length }))
  }
  const clip = readJson(`${cache}.json`)
  const bytes = fs.readFileSync(`${cache}.rgb`)
  const size = clip.width * clip.height * 3
  const picture = (i) => bytes.subarray(i * size, (i + 1) * size)
  return {
    ...clip,
    usual: picture(0),
    frames: Array.from({ length: clip.count }, (_, k) => picture(k + 1)),
  }
}

async function loadPainting(shape, clip, plan, { work, server, name, log }) {
  const job = { prompt: `${shape.prompt} ${STYLE}`, size: `${plan.width}x${plan.height}` }
  const png = encodePng(drawCanvas(clip, plan))
  const key = sha256(JSON.stringify([MODEL, job, shape.seed, sha256(png)])).slice(0, 10)
  const file = path.join(work, `${name}-around-${key}.png`)
  if (!fs.existsSync(file)) {
    log(`  painting around the ${name} version…`)
    writeAtomic(file, await paintCanvas(server, { ...job, png, seed: shape.seed }))
  }
  return decodeImage(fs.readFileSync(file))
}

const STYLE =
  'Same place, same light, same flat hard-edged pixel art with small crisp square pixels, exactly the same muted colours and contrast. No people, no text, no frame, no second copy of the subject. One seamless full picture, no white bars left.'

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      draft: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      'api-base': { type: 'string', default: 'http://127.0.0.1:8081/v1' },
      'timeout-ms': { type: 'string', default: '900000' },
    },
  })
  if (values.help || positionals.length !== 1) return console.log(HELP)
  const recipeFile = path.resolve(positionals[0])
  if (path.relative(LOCAL_STORE_DIR, recipeFile).startsWith('..'))
    throw new Error('the recipe must be in store/, so that it is never committed')
  const recipe = readJson(recipeFile)
  if (recipe.personal !== true) throw new Error('the recipe needs "personal": true')
  const server = {
    apiBase: values['api-base'],
    apiKey: process.env.RUNE_API_KEY || '',
    timeoutMs: Number(values['timeout-ms']),
  }
  const folder = path.join(LOCAL_STORE_DIR, 'pixel')
  const work = path.join(folder, '.work', recipe.id)
  const outDir = values.draft ? path.join(work, 'draft') : folder
  const log = console.log
  const unlock = lockStore(LOCAL_STORE_DIR)
  try {
    fs.mkdirSync(work, { recursive: true })
    fs.mkdirSync(outDir, { recursive: true })
    log(`${recipe.id}: "${recipe.title}"`)
    const clip = loadClip(recipe, work, log)
    const { width, height, seconds, fps, count } = { ...clip, ...clip.loop }
    log(`  ${width}×${height} art pixels, ${count} pictures, ${seconds} s`)
    for (const [name, shape] of Object.entries(recipe.shapes)) {
      const plan = planCanvas(shape, clip, name === 'landscape' ? 1920 : 2400)
      const painted = await loadPainting(shape, clip, plan, { work, server, name, log })
      const { draw, report } = extend(clip, recipe, shape, painted, plan)
      const frames = clip.frames.map((_, k) => draw(k))
      checkUntouched(clip, shape, (k) => frames[k])
      const [W, H] = shape.grid
      const size = { width: W, height: H }
      const names = fileNames(recipe.id, name)
      const video = path.join(work, names.video)
      await encodeLoop(video, { ...size, fps, scale: shape.scale, count, frame: (k) => frames[k] })
      const { problems, ...seen } = checkClose(decodeLoop(video, { ...size, fps, count }), frames)
      if (problems.length) throw new Error(`${name}: ${problems.join('; ')}`)
      fs.copyFileSync(video, path.join(outDir, names.video))
      const still = encodePng(enlarge({ ...size, data: frames[0] }, shape.scale))
      writeAtomic(path.join(outDir, names.still), still)
      log(`  ${name}: ${JSON.stringify({ ...seen, leaves: report.crossings })}`)
    }
    if (values.draft) return
    const { items: _, ...base } = readJson(path.join(ROOT, 'public', 'store', 'pixel.json'))
    const file = path.join(LOCAL_STORE_DIR, 'pixel-local.json')
    saveItem(file, base, toItem(recipe, buildPalette([{ data: clip.usual }], 64, 1), folder))
    log(`  saved in ${file}, for your own devices only`)
  } finally {
    unlock()
  }
}

main().catch((err) => {
  console.error(`\nRestoring failed: ${err.message}`)
  process.exitCode = 1
})