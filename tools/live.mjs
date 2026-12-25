#!/usr/bin/env node
/**
 * MFrame Live Wallpaper Pipeline
 *
 * Optimizes the source clip of every item that has one, and saves it as the item's live
 * version, with its first picture as the still one.
 *
 * An item needs a `clip` with the `url` (path or address) of a real video. It is trimmed, its
 * end is faded into its start so it repeats without a jump, and it is saved as a small, silent
 * H.264 loop.
 *
 * Usage:
 *   bun tools/live.mjs
 *   bun tools/live.mjs --id live-aurora-veil --overwrite
 *   bun tools/live.mjs --dry-run
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { FFMPEG } from './lib/ffmpeg.mjs'
import { listCollections, saveVariations, toVariation } from './lib/collections.mjs'
import { lockStore, readJson, writeAtomic } from './lib/files.mjs'
import { loadBytes } from './lib/source.mjs'
import { LOCAL_STORE_DIR, itemDir, versionFile } from './lib/store.mjs'

const WIDTH = 1920
const HEIGHT = 1080
const FPS = 30
const DEFAULT_CROSSFADE = 1.5
// The app refuses larger videos.
const MAX_VIDEO_BYTES = 200 * 1024 * 1024

function parseArgs(argv) {
  const opts = {
    collection: /** @type {string | undefined} */ (undefined),
    id: /** @type {string | null} */ (null),
    overwrite: false,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--collection' && argv[i + 1]) opts.collection = argv[++i]
    else if (a === '--id' && argv[i + 1]) opts.id = argv[++i]
    else if (a === '--overwrite') opts.overwrite = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a !== '--help' && a !== '-h') throw new Error(`Unknown option: ${a}. See --help.`)
    else {
      console.log(`MFrame Live Wallpaper Pipeline

Options:
  --collection <name>     Only this one (default: every collection in store/ except NSFW)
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
  const targets = listCollections(opts.collection).flatMap(({ file, name }) =>
    readJson(file)
      .items.filter((i) => i.clip && (!opts.id || i.id === opts.id))
      .map((item) => ({ item, file, name })),
  )
  if (targets.length === 0) return console.log('No wallpaper with a clip was found.')
  const unlock = opts.dryRun ? () => {} : lockStore(LOCAL_STORE_DIR)

  const kind = { style: 'real', aspect: '16:9' }
  const pathsOf = (name, id) => ({
    assetDir: itemDir(name, id),
    loop: versionFile(name, id, { ...kind, motion: 'live' }, 'mp4'),
    wide: versionFile(name, id, { ...kind, motion: 'static' }, 'jpg'),
  })

  let failed = 0
  for (const { item, file, name } of targets) {
    console.log(`\n[${name}] ${item.id} — "${item.title}"`)
    const { assetDir, loop, wide } = pathsOf(name, item.id)
    const { url: clip, start = 0, seconds, crossfade: fade = DEFAULT_CROSSFADE, focus } = item.clip
    if (opts.dryRun) {
      console.log(`  would optimize ${clip ?? '(no video, fails)'} into ${loop}`)
      continue
    }

    try {
      if (!clip) throw new Error('the clip has no "url"')

      if (opts.overwrite || !fs.existsSync(loop)) {
        // Kept, so encoding again with other settings does not download it again.
        fs.mkdirSync(assetDir, { recursive: true })
        const clipPath = path.join(assetDir, 'source.mp4')
        if (!fs.existsSync(clipPath)) {
          const bytes = await loadBytes(clip, assetDir, {
            limit: MAX_VIDEO_BYTES * 2,
            timeoutMs: 300_000,
          })
          writeAtomic(clipPath, bytes)
        }
        const available = clipSeconds(clipPath) - start
        const length = Math.min(seconds ?? available, available)
        if (length <= fade * 2) throw new Error('clip is too short for its crossfade')

        // Encode beside the target, so an interrupted run is not mistaken for a result.
        const partPath = `${loop}.part.mp4`
        const input = ['-ss', String(start), '-t', String(length), '-i', clipPath]
        const filters = ['-filter_complex', loopFilter(length, fade, focus), '-map', '[out]']
        ffmpeg([...input, ...filters, ...ENCODE, partPath])
        if (fs.statSync(partPath).size > MAX_VIDEO_BYTES) {
          fs.rmSync(partPath)
          throw new Error('loop is over 200 MB; use a shorter clip')
        }
        fs.renameSync(partPath, loop)
      }

      // The poster is the loop's first frame, so starting the video does not jump.
      ffmpeg(['-i', loop, '-frames:v', '1', '-q:v', '2', wide])
      const size = { width: WIDTH, height: HEIGHT }
      saveVariations(file, item.id, [
        toVariation('live', 'real', size, wide, { video: loop, origin: 'original' }),
        toVariation('static', 'real', size, wide, { origin: 'poster' }),
      ])
      const megabytes = (fs.statSync(loop).size / 1024 / 1024).toFixed(1)
      console.log(`  loop: ${loop} (${megabytes} MB)`)
    } catch (err) {
      failed++
      console.error(`  failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  unlock()
  if (failed) throw new Error(`${failed} item(s) failed`)
}

main().catch((err) => {
  console.error(`\nLive pipeline failed: ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})