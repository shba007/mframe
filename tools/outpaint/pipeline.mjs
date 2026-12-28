/**
 * The stages for one registry: load → plan → paint → join → check → save.
 * An item is only saved once every screen shape it needs has passed its checks.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  findVariation,
  isClosed,
  isCollection,
  originalOf,
  saveVariations,
  toVariation,
} from '../lib/collections.mjs'
import { mergeLocalCopy } from '../lib/registry.mjs'
import { originalFile as originalIn, outpaintState, versionFile } from '../lib/store.mjs'
import { compose } from './composite.mjs'
import { FatalError, paintCanvas, paintModel } from '../lib/image-server.mjs'
import { BARS, buildPrompt, drawCanvas, planLayout, sceneFor } from './plan.mjs'
import { decodeImage, encodePng, resizeImage } from '../lib/raster.mjs'
import { loadPicture } from '../lib/source.mjs'
import { readJson, sha256, writeAtomic, writeJson } from '../lib/files.mjs'
import { checkPainted, checkResult } from './verify.mjs'

// Raise this when the output changes, so that older results are made again.
const VERSION = 2

/** The shapes this tool makes, in a collection's own words. */
const VIEWS = { landscape: '16:9', portrait: '9:20' }

/** Why an item is left alone, or null. */
function skipReason(item, labels) {
  if (isClosed(...labels, item.id, item.title, item.category, item.tags)) return 'NSFW'
  return item.video ? 'live wallpaper' : null
}

export function validateRegistry(registry, file) {
  if (!registry || !Array.isArray(registry.items))
    throw new Error(`Registry JSON missing "items" array: ${file}`)
  const seen = new Set()
  for (const { id } of registry.items) {
    // The id becomes a file name.
    if (typeof id !== 'string' || !/^[\w-]+$/.test(id))
      throw new Error(`Bad item id: ${JSON.stringify(id)}`)
    if (seen.has(id)) throw new Error(`Two items share the id ${id}`)
    seen.add(id)
  }
  return registry
}

/** An item of the second format, as the stages below see it. */
function view(item) {
  const own = originalOf(item)
  const url = (aspect) => findVariation(item, 'static', 'real', aspect)?.url
  if (!own) return { ...item, video: 'its versions are all made by other tools' }
  const variants = { landscape: url(VIEWS.landscape), portrait: url(VIEWS.portrait) }
  return { ...item, url: own.url, variants }
}

/** Paints one screen shape, trying again when a result does not pass its checks. */
export async function outpaint(
  original,
  plan,
  { paint, attempts, seed = 42, scene, log, waitMs = 2000 },
) {
  const own = resizeImage(original, plan.box.width, plan.box.height)
  const size = `${plan.canvas.width}x${plan.canvas.height}`
  let problem = ''
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // The same request gives the same picture, so every try is a little different.
    const bar = BARS[(attempt - 1) % BARS.length]
    try {
      const png = encodePng(drawCanvas(own, plan, bar))
      const prompt = buildPrompt(plan, bar, scene)
      const painted = decodeImage(await paint({ png, prompt, size, seed: seed + attempt - 1 }))
      let problems = checkPainted(painted, own, plan, bar)
      if (problems.length === 0) {
        const { image, report } = compose(own, painted, plan)
        const bytes = encodePng(image)
        // Checks the file as it will be read back, not the pixels in memory.
        problems = checkResult(decodeImage(bytes), own, plan, report)
        if (problems.length === 0) return bytes
      }
      problem = problems.join(', ')
    } catch (err) {
      if (err instanceof FatalError || err.refused) throw err
      problem = err.message
      await new Promise((resolve) => setTimeout(resolve, waitMs * attempt))
    }
    log(`    try ${attempt} of ${attempts}: ${problem}`)
  }
  throw new Error(problem)
}

/** @returns counts of what happened: made, ready, skipped, failed, and the ids found */
export async function processRegistry(
  { name, file, outFile, assetDir },
  opts,
  backup,
  log = console.log,
) {
  const source = validateRegistry(readJson(file), file)
  const registry = validateRegistry(mergeLocalCopy(source, file, outFile), outFile)
  const savedIds = new Set(fs.existsSync(outFile) ? readJson(outFile).items.map((i) => i.id) : [])
  // Collections have a folder per wallpaper; files of the first format stay where they were.
  const second = isCollection(registry)
  const store = path.dirname(assetDir)
  const manifestFile = second ? outpaintState(name, store) : path.join(assetDir, '.outpaint.json')
  const manifest = readJson(manifestFile, {})
  const result = { made: 0, ready: 0, skipped: 0, failed: [], found: [] }
  const paint = opts.paint ?? ((job) => paintCanvas(opts, job))

  const save = (change) => {
    backup.copyOnce(outFile)
    // Read again, so that an edit made during a long run is kept.
    const latest = fs.existsSync(outFile) ? readJson(outFile) : registry
    change(latest)
    latest.updatedAt = new Date().toISOString()
    writeJson(outFile, latest)
  }

  const items = second ? registry.items.map(view) : registry.items
  const known = opts.ids.length ? items.filter((i) => opts.ids.includes(i.id)) : items
  for (const item of known) {
    result.found.push(item.id)
    const skip = skipReason(item, [name, registry.name])
    if (skip && !(skip === 'NSFW' && opts.nsfw)) {
      result.skipped++
      continue
    }
    try {
      log(`[${name}] ${item.id}`)
      const bytes = await loadPicture(item.url, assetDir)
      const original = decodeImage(bytes)
      const hash = sha256(bytes)
      const remote = /^https?:/i.test(item.url) || item.url.startsWith('/store/')
      const originalFile = remote
        ? second
          ? originalIn(name, item.id, original.format, store)
          : path.join(assetDir, `${item.id}-original.${original.format}`)
        : path.resolve(assetDir, item.url)
      if (remote && !opts.dryRun) writeAtomic(originalFile, bytes)

      const variants = {}
      const fresh = {}
      for (const shape of ['landscape', 'portrait']) {
        const plan = planLayout(original, opts.targets[shape])
        if (plan.fits) {
          variants[shape] = originalFile
          log(`  ${shape}: the original already fits`)
          continue
        }
        const scene = sceneFor(item, shape)
        const kind = { motion: 'static', style: 'real', aspect: VIEWS[shape] }
        const target = second
          ? versionFile(name, item.id, kind, 'png', store)
          : path.join(assetDir, `${item.id}-${shape}-outpaint.png`)
        const label = path.relative(assetDir, target).replaceAll('\\', '/')
        const key = [
          VERSION,
          paintModel(),
          hash,
          plan.target.width,
          plan.target.height,
          scene,
        ].join('|')
        variants[shape] = target
        if (
          !(opts.overwrite && (opts.only ?? shape) === shape) &&
          // A version that `tools/variations.mjs` made has no entry, and is left as it is.
          (manifest[label] === key || (second && !manifest[label])) &&
          fs.existsSync(target)
        ) {
          log(`  ${shape}: ready`)
          continue
        }
        if (opts.dryRun || opts.downloadOnly) {
          log(
            `  ${shape}: to make, ${plan.box.width}×${plan.box.height} original on ${plan.target.width}×${plan.target.height}`,
          )
          if (opts.downloadOnly) delete variants[shape]
          else result.made++
          continue
        }
        const started = Date.now()
        const png = await outpaint(original, plan, { ...opts, scene, paint, log })
        // Saved at once, so an interrupted run does not have to make it again.
        backup.move(path.join(name, path.dirname(label)), target)
        writeAtomic(target, png)
        manifest[label] = key
        writeJson(manifestFile, manifest)
        fresh[shape] = true
        result.made++
        log(`  ${shape}: made in ${Math.round((Date.now() - started) / 1000)} s`)
      }
      if (opts.dryRun) continue

      if (second) {
        backup.copyOnce(outFile)
        if (!fs.existsSync(outFile)) writeJson(outFile, registry)
        const { variants: _, url: __, ...base } = item
        const versions = Object.entries(variants)
          .filter(([, file]) => file !== originalFile)
          .map(([shape, file]) => ({
            ...toVariation('static', 'real', opts.targets[shape], file, { origin: 'outpaint' }),
            aspect: VIEWS[shape],
          }))
        const own = toVariation('static', 'real', original, originalFile, { origin: 'original' })
        const isPoster = originalOf(item).origin === 'poster'
        saveVariations(outFile, item.id, isPoster ? versions : [own, ...versions], base)
        if (Object.keys(fresh).length === 0) result.ready++
        continue
      }

      const before = Object.values(item.variants ?? {})
        .filter(Boolean)
        .map((v) => path.resolve(assetDir, v))
      save((latest) => {
        let entry = latest.items.find((i) => i.id === item.id)
        if (!entry) {
          // Removed by hand during the run: stays removed. New from the shared registry: added.
          if (savedIds.has(item.id)) return
          latest.items.push((entry = { ...item }))
        }
        entry.url = originalFile
        entry.dimensions = `${original.width}×${original.height}`
        entry.variants = opts.downloadOnly ? { ...entry.variants, ...variants } : variants
        entry.orientation = 'universal'
        entry.outpaint = true
        // Left from when versions were cut out of the original.
        delete entry.focus
        delete entry.framing
      })
      // Older versions that nothing points at any more.
      const inUse = new Set([originalFile, ...Object.values(variants)])
      if (!opts.downloadOnly)
        for (const old of before)
          if (!inUse.has(old) && path.dirname(old) === path.resolve(assetDir))
            backup.move(name, old)
      if (Object.keys(fresh).length === 0) result.ready++
    } catch (err) {
      if (err instanceof FatalError) throw err
      result.failed.push(item.id)
      log(`  failed, nothing was replaced: ${err.message}`)
    }
  }
  return result
}