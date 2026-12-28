#!/usr/bin/env node
/**
 * MFrame Restore. Turns a screen recording of pixel art into a clean live wallpaper for the
 * user's own devices. The recipe, the art and the result all stay in `store/`, which git
 * ignores, and the item is marked `personal`.
 *
 *   bun tools/restore.mjs store/<collection>/<id>/recipe.json
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { localCollection, saveVariations, toVariation } from './lib/collections.mjs'
import { lockStore, readJson, sha256, writeAtomic } from './lib/files.mjs'
import { SERVER_OPTIONS, paintCanvas, paintModel, serverFrom } from './lib/image-server.mjs'
import { decodeImage, encodePng } from './lib/raster.mjs'
import { LOCAL_STORE_DIR, ROOT, itemDir, pixelWorkDir, versionName } from './lib/store.mjs'
import { decodeLoop, encodeLoop, enlarge } from './pixel/encode.mjs'
import { checkUntouched, drawCanvas, extend, planCanvas } from './pixel/extend.mjs'
import { buildPalette } from './pixel/palette.mjs'
import { describe } from './pixel/pipeline.mjs'
import { mend } from './pixel/mend.mjs'
import { readRecording, restore } from './pixel/restore.mjs'
import { checkClose } from './pixel/verify.mjs'

const HELP = `MFrame Restore

Cleans up a screen recording of pixel art and carries it on to fill the screen.

  bun tools/restore.mjs <recipe.json>

  --draft             Everything stays in store/_work/pixel/
  --api-base <url>    (default: OUTPAINT_API_BASE in .env)
  --timeout-ms <n>    Longest wait for the image server (default: 600000)
`

/** The clean art, kept in the work folder because finding it takes half a minute. */
function loadClip(recipe, work, log) {
  const file = path.resolve(ROOT, recipe.recording)
  const code = ['restore', 'seamless', 'smooth'].map((n) =>
    fs.readFileSync(path.join(ROOT, `tools/pixel/${n}.mjs`)),
  )
  const pictures = recipe.seamless ?? 0
  const key = sha256(
    Buffer.concat([fs.readFileSync(file), ...code, Buffer.from([pictures])]),
  ).slice(0, 10)
  const cache = path.join(work, `clip-${key}`)
  if (!fs.existsSync(`${cache}.json`)) {
    log('  restoring the recording…')
    const { frames, usual, grid, ...clip } = restore(readRecording(file), pictures)
    writeAtomic(`${cache}.rgb`, Buffer.concat([usual, ...frames]))
    writeAtomic(`${cache}.json`, JSON.stringify({ ...clip, grid, count: frames.length }))
  }
  const clip = readJson(`${cache}.json`)
  const bytes = fs.readFileSync(`${cache}.rgb`)
  const size = clip.width * clip.height * 3
  const picture = (i) => bytes.subarray(i * size, (i + 1) * size)
  const frames = Array.from({ length: clip.count }, (_, k) => picture(k + 1))
  const whole = trimmed(mend({ ...clip, usual: picture(0), frames }, recipe.patches), recipe.trim)
  // Where much moves, what is usual is a blur; one picture of the clip is a better guide.
  const median = whole.usual
  return {
    ...whole,
    median,
    usual: recipe.still === undefined ? median : whole.frames[recipe.still],
  }
}

/** Leaves out columns or rows at the edges: [left, top, right, bottom]. */
function trimmed(clip, [left, top, right, bottom] = [0, 0, 0, 0]) {
  const [width, height] = [clip.width - left - right, clip.height - top - bottom]
  if (width === clip.width && height === clip.height) return clip
  const cut = (picture) =>
    Buffer.concat(
      Array.from({ length: height }, (_, y) => {
        const from = ((y + top) * clip.width + left) * 3
        return picture.subarray(from, from + width * 3)
      }),
    )
  return { ...clip, width, height, usual: cut(clip.usual), frames: clip.frames.map(cut) }
}

async function loadPainting(shape, clip, plan, { work, server, name, log }) {
  const job = { prompt: `${shape.prompt} ${STYLE}`, size: `${plan.width}x${plan.height}` }
  const png = encodePng(drawCanvas(clip, plan))
  const key = sha256(JSON.stringify([paintModel(), job, shape.seed, sha256(png)])).slice(0, 10)
  const file = path.join(work, `${name}-around-${key}.png`)
  if (!fs.existsSync(file)) {
    log(`  painting around the ${name} version…`)
    writeAtomic(file, await paintCanvas(server, { ...job, png, seed: shape.seed }))
  }
  return decodeImage(fs.readFileSync(file))
}

const STYLE =
  'Same place, same light, same flat hard-edged pixel art with small crisp square pixels, exactly the same muted colours and contrast. No people, no text, no frame, no second copy of the subject. One seamless full picture, no white bars left.'

const fileNames = (shape) => {
  const kind = { style: 'pixel', aspect: shape === 'portrait' ? '9:20' : '16:9' }
  return {
    video: versionName({ ...kind, motion: 'live' }, 'mp4'),
    still: versionName({ ...kind, motion: 'static' }, 'png'),
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      draft: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      ...SERVER_OPTIONS,
    },
  })
  if (values.help || positionals.length !== 1) return console.log(HELP)
  const recipeFile = path.resolve(positionals[0])
  if (path.relative(LOCAL_STORE_DIR, recipeFile).startsWith('..'))
    throw new Error('the recipe must be in store/, so that it is never committed')
  const recipe = readJson(recipeFile)
  if (!recipe.collection) throw new Error('the recipe needs a "collection", such as "places"')
  if (recipe.personal !== true) throw new Error('the recipe needs "personal": true')
  const server = serverFrom(values)
  const folder = itemDir(recipe.collection, recipe.id)
  const work = pixelWorkDir(recipe.id)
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
      const names = fileNames(name)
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
    const versions = Object.entries(recipe.shapes).flatMap(([name, { grid, scale }]) => {
      const size = { width: grid[0] * scale, height: grid[1] * scale }
      const names = fileNames(name)
      const [url, video] = [path.join(folder, names.still), path.join(folder, names.video)]
      return [
        toVariation('live', 'pixel', size, url, { video, origin: 'recording' }),
        toVariation('static', 'pixel', size, url, { origin: 'poster' }),
      ]
    })
    const file = localCollection(recipe.collection)
    const item = describe(recipe, buildPalette([{ data: clip.usual }], 64, 1))
    saveVariations(file, item.id, versions, item)
    log(`  saved in ${file}, for your own devices only`)
  } finally {
    unlock()
  }
}

main().catch((err) => {
  console.error(`\nRestoring failed: ${err.message}`)
  process.exitCode = 1
})