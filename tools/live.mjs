#!/usr/bin/env node
/**
 * MFrame Live Wallpaper Pipeline
 *
 * The moving counterpart of `outpaint.mjs`: reads a live registry, optimizes each
 * item's clip into `store/<name>/` and saves `store/<name>-local.json`.
 *
 * Every item needs a real `video` (path or URL). It is trimmed, its end is faded into
 * its start so it repeats without a jump, and it is saved as a small, silent H.264 loop.
 * Stills are taken from the loop per orientation, for wherever the video is not playing.
 *
 * Usage:
 *   bun tools/live.mjs
 *   bun tools/live.mjs --id live-aurora-veil --overwrite
 *   bun tools/live.mjs --dry-run
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { ROOT, loadSourceBytes, resolveRegistryFile } from './lib/registry.mjs'

const WIDTH = 1920
const HEIGHT = 1080
const FPS = 30
const DEFAULT_CROSSFADE = 1.5
// The app refuses larger videos.
const MAX_VIDEO_BYTES = 200 * 1024 * 1024

// FFMPEG wins, then a copy unpacked into tools/bin, then whatever is on PATH.
const BUNDLED = path.join(ROOT, 'tools', 'bin', 'ffmpeg.exe')
const FFMPEG =
  process.env.FFMPEG ||
  (process.platform === 'win32' && fs.existsSync(BUNDLED) ? BUNDLED : 'ffmpeg')

function parseArgs(argv) {
  const opts = {
    registry: 'live',
    id: /** @type {string | null} */ (null),
    overwrite: false,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--registry' && argv[i + 1]) opts.registry = argv[++i]
    else if (a === '--id' && argv[i + 1]) opts.id = argv[++i]
    else if (a === '--overwrite') opts.overwrite = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--help' || a === '-h') {
      console.log(`MFrame Live Wallpaper Pipeline

Options:
  --registry <name|path>  store/<name>.json, else public/store/<name>.json, or a JSON path
                          (default: live)
  --id <wallpaper-id>     Only process a single item by id
  --overwrite             Encode loops again even if they already exist
  --dry-run               Print planned actions without network or file changes
`)
      process.exit(0)
    }
  }
  return opts
}

function ffmpeg(args) {
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error', ...args], { stdio: 'pipe' })
}

/** Scales to cover the frame and crops at `focus` (0..1 on each axis). */
function cover(width, height, focus = {}) {
  const clamp = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5))
  return (
    `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,` +
    `crop=${width}:${height}:(iw-ow)*${clamp(focus.x)}:(ih-oh)*${clamp(focus.y)}`
  )
}

function clipSeconds(file) {
  const { stderr } = spawnSync(FFMPEG, ['-hide_banner', '-i', file], { encoding: 'utf8' })
  const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr ?? '')
  if (!match) throw new Error('could not read the length of the clip')
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
}

/**
 * Starts the loop `fade` seconds in and fades its end into the skipped beginning, so
 * the last frame leads straight into the first. A fade of 0 keeps the clip as it is.
 */
function loopFilter(length, fade, focus) {
  const base = `[0:v]${cover(WIDTH, HEIGHT, focus)},fps=${FPS},format=yuv420p`
  if (!fade) return `${base}[out]`
  return (
    `${base},split[a][b];` +
    `[a]trim=start=${fade},setpts=PTS-STARTPTS[body];` +
    `[b]trim=end=${fade},setpts=PTS-STARTPTS[head];` +
    `[body][head]xfade=transition=fade:duration=${fade}:offset=${length - 2 * fade}[out]`
  )
}

const ENCODE = [
  '-an',
  '-c:v',
  'libx264',
  '-preset',
  'slow',
  '-crf',
  '22',
  '-pix_fmt',
  'yuv420p',
  '-movflags',
  '+faststart',
]

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const { name, file, outFile, assetDir } = resolveRegistryFile(opts.registry)
  if (!fs.existsSync(file)) throw new Error(`Registry file not found: ${file}`)

  const source = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(source.items)) throw new Error(`Registry JSON missing "items" array: ${file}`)
  const targets = opts.id ? source.items.filter((i) => i.id === opts.id) : source.items
  if (targets.length === 0) {
    console.log(`No matching items found for registry "${name}".`)
    return
  }
  if (!opts.dryRun) fs.mkdirSync(assetDir, { recursive: true })

  const pathsOf = (item) => ({
    loop: path.join(assetDir, `${item.id}-loop.mp4`),
    wide: path.join(assetDir, `${item.id}-poster.jpg`),
    tall: path.join(assetDir, `${item.id}-portrait.jpg`),
  })

  let failed = 0
  for (const item of targets) {
    console.log(`\n[${name}] ${item.id} — "${item.title}"`)
    const { loop, wide, tall } = pathsOf(item)
    // `video` is replaced by the loop in the output, so the source is kept aside.
    const clip = item.sourceVideo ?? item.video
    if (opts.dryRun) {
      console.log(`  would optimize ${clip ?? '(no video, fails)'} into ${loop}`)
      continue
    }

    try {
      if (!clip) throw new Error('no "video"; a live wallpaper needs a real clip')

      if (opts.overwrite || !fs.existsSync(loop)) {
        // Kept, so encoding again with other settings does not download it again.
        const clipPath = path.join(assetDir, `${item.id}-source.mp4`)
        if (!fs.existsSync(clipPath)) {
          const bytes = await loadSourceBytes(clip, assetDir)
          fs.writeFileSync(`${clipPath}.part`, bytes)
          fs.renameSync(`${clipPath}.part`, clipPath)
        }
        const start = item.start ?? 0
        const available = clipSeconds(clipPath) - start
        const length = Math.min(item.seconds ?? available, available)
        const fade = item.crossfade ?? DEFAULT_CROSSFADE
        if (length <= fade * 2) throw new Error('clip is too short for its crossfade')

        // Encode beside the target, so an interrupted run is not mistaken for a result.
        const partPath = path.join(assetDir, `${item.id}-loop.part.mp4`)
        const input = ['-ss', String(start), '-t', String(length), '-i', clipPath]
        const filters = ['-filter_complex', loopFilter(length, fade, item.focus), '-map', '[out]']
        ffmpeg([...input, ...filters, ...ENCODE, partPath])
        if (fs.statSync(partPath).size > MAX_VIDEO_BYTES) {
          fs.rmSync(partPath)
          throw new Error('loop is over 200 MB; use a shorter clip')
        }
        fs.renameSync(partPath, loop)
      }

      // The poster is the loop's first frame, so starting the video does not jump.
      ffmpeg(['-i', loop, '-frames:v', '1', '-q:v', '2', wide])
      ffmpeg([
        '-i',
        loop,
        '-vf',
        cover(1080, 1920, item.focus),
        '-frames:v',
        '1',
        '-q:v',
        '2',
        tall,
      ])
      const megabytes = (fs.statSync(loop).size / 1024 / 1024).toFixed(1)
      console.log(`  loop: ${loop} (${megabytes} MB)`)
    } catch (err) {
      failed++
      console.error(`  failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // Items without a loop yet stay out, so everything in the output really moves.
  const items = source.items
    .filter((item) => Object.values(pathsOf(item)).every((file) => fs.existsSync(file)))
    .map((item) => {
      const { loop, wide, tall } = pathsOf(item)
      return {
        ...item,
        sourceVideo: item.sourceVideo ?? item.video,
        url: wide,
        video: loop,
        variants: { landscape: wide, portrait: tall },
        orientation: 'universal',
        dimensions: `${WIDTH}×${HEIGHT}`,
        resolution: '1080p',
      }
    })
  if (!opts.dryRun && items.length > 0) {
    const out = { ...source, items, updatedAt: new Date().toISOString() }
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n', 'utf8')
    console.log(`\nUpdated registry: ${outFile}`)
  }
  if (failed) throw new Error(`${failed} item(s) failed`)
}

main().catch((err) => {
  console.error(`\nLive pipeline failed: ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})