#!/usr/bin/env node
/**
 * MFrame Outpaint Pipeline
 *
 * Downloads source wallpapers from a registry JSON in `public/store/<name>.json`,
 * stores originals in `public/store/<name>/`, and uses an OpenAI-compatible
 * image editing API (default: http://127.0.0.1:8081/v1) to outpaint the missing
 * orientation variant (`landscape` <-> `portrait`).
 *
 * Auth: reads `RUNE_API_KEY` from environment (never hardcoded).
 *
 * Usage:
 *   RUNE_API_KEY=... bun tools/outpaint.mjs --registry curated
 *   RUNE_API_KEY=... bun tools/outpaint.mjs --registry celebs --id celeb-studio-portrait-01
 *   bun tools/outpaint.mjs --registry curated --dry-run
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const ROOT = path.resolve(import.meta.dirname, '..')
const PUBLIC_STORE_DIR = path.join(ROOT, 'public', 'store')
const LOCAL_STORE_DIR = path.join(ROOT, 'store')

const DEFAULT_API_BASE = process.env.OUTPAINT_API_BASE || 'http://127.0.0.1:8081/v1'
const DEFAULT_MODEL = process.env.OUTPAINT_MODEL || 'qwen-image-2.1-uncensored-7b-q8-0'
const DEFAULT_LANDSCAPE_SIZE = process.env.OUTPAINT_LANDSCAPE_SIZE || '1024x576'
const DEFAULT_PORTRAIT_SIZE = process.env.OUTPAINT_PORTRAIT_SIZE || '576x1024'
const DEFAULT_INPUT_MAX_EDGE = Number(process.env.OUTPAINT_INPUT_MAX_EDGE || 1024)
const DEFAULT_TIMEOUT_MS = Number(process.env.OUTPAINT_TIMEOUT_MS || 600_000)

function parseArgs(argv) {
  const opts = {
    registry: 'curated',
    id: /** @type {string | null} */ (null),
    overwrite: false,
    dryRun: false,
    downloadOnly: false,
    model: DEFAULT_MODEL,
    apiBase: DEFAULT_API_BASE.replace(/\/+$/, ''),
    landscapeSize: DEFAULT_LANDSCAPE_SIZE,
    portraitSize: DEFAULT_PORTRAIT_SIZE,
    inputMaxEdge: DEFAULT_INPUT_MAX_EDGE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--registry' && argv[i + 1]) opts.registry = argv[++i]
    else if (a === '--id' && argv[i + 1]) opts.id = argv[++i]
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i]
    else if (a === '--api-base' && argv[i + 1]) opts.apiBase = argv[++i].replace(/\/+$/, '')
    else if (a === '--landscape-size' && argv[i + 1]) opts.landscapeSize = argv[++i]
    else if (a === '--portrait-size' && argv[i + 1]) opts.portraitSize = argv[++i]
    else if (a === '--input-max-edge' && argv[i + 1])
      opts.inputMaxEdge = Number(argv[++i]) || DEFAULT_INPUT_MAX_EDGE
    else if (a === '--timeout-ms' && argv[i + 1])
      opts.timeoutMs = Number(argv[++i]) || DEFAULT_TIMEOUT_MS
    else if (a === '--overwrite') opts.overwrite = true
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--download-only') opts.downloadOnly = true
    else if (a === '--help' || a === '-h') {
      console.log(`MFrame Outpaint Pipeline

Options:
  --registry <name|path>     Registry name in public/store/ or JSON path (default: curated)
  --id <wallpaper-id>        Only process a single item by id
  --model <model-id>         OpenAI image edit model (default: ${DEFAULT_MODEL})
  --api-base <url>           OpenAI-compatible API base (default: ${DEFAULT_API_BASE})
  --landscape-size <WxH>     Target landscape output size (default: ${DEFAULT_LANDSCAPE_SIZE})
  --portrait-size <WxH>      Target portrait output size (default: ${DEFAULT_PORTRAIT_SIZE})
  --download-only            Download originals into public/store/<name>/ without outpainting
  --overwrite                Regenerate variants even if files already exist
  --dry-run                  Print planned actions without network or file changes
`)
      process.exit(0)
    }
  }
  return opts
}

function resolveRegistryFile(regArg) {
  if (regArg.endsWith('.json') || regArg.includes('/') || regArg.includes('\\')) {
    const file = path.resolve(ROOT, regArg)
    const name = path.basename(file, '.json')
    // `curated-local.json` shares `store/curated/`, so images are never stored twice.
    return { name, file, assetDir: path.join(LOCAL_STORE_DIR, name.replace(/-local$/, '')) }
  }
  const localCandidate = path.join(LOCAL_STORE_DIR, `${regArg}.json`)
  const file = fs.existsSync(localCandidate)
    ? localCandidate
    : path.join(PUBLIC_STORE_DIR, `${regArg}.json`)
  return { name: regArg, file, assetDir: path.join(LOCAL_STORE_DIR, regArg) }
}

/**
 * Lightweight pure-JS image dimension reader for PNG and JPEG buffers.
 */
function detectImageSize(buf) {
  // PNG signature + IHDR chunk
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      ext: 'png',
      mime: 'image/png',
    }
  }
  // JPEG SOF0/SOF1/SOF2 marker scan
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break
      const marker = buf[i + 1]
      const len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xc3) {
        return {
          height: buf.readUInt16BE(i + 5),
          width: buf.readUInt16BE(i + 7),
          ext: 'jpg',
          mime: 'image/jpeg',
        }
      }
      if (len < 2) break
      i += 2 + len
    }
    return { width: 0, height: 0, ext: 'jpg', mime: 'image/jpeg' }
  }
  return { width: 0, height: 0, ext: 'png', mime: 'image/png' }
}

function classifyOrientation(width, height, fallbackDims = '') {
  if (width > 0 && height > 0) {
    return width >= height ? 'landscape' : 'portrait'
  }
  const m = String(fallbackDims).match(/(\d+)\s*[×x]\s*(\d+)/)
  if (m) {
    const w = Number(m[1])
    const h = Number(m[2])
    if (w > 0 && h > 0) return w >= h ? 'landscape' : 'portrait'
  }
  return 'landscape'
}

async function loadSourceBytes(source, assetDir) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    const resp = await fetch(source, { headers: { 'User-Agent': 'MFrame-Outpaint/1.0' } })
    if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${source}`)
    return Buffer.from(await resp.arrayBuffer())
  }
  if (source.startsWith('/store/')) {
    const localPath = path.join(ROOT, 'public', source.replace(/^\/+/, ''))
    return fs.readFileSync(localPath)
  }
  const resolved = path.isAbsolute(source) ? source : path.resolve(assetDir, source)
  return fs.readFileSync(resolved)
}

async function prepareInputForApi(imageBuf, info, maxEdge = 1536) {
  if (info.width > 0 && info.height > 0 && Math.max(info.width, info.height) <= maxEdge) {
    return { buf: imageBuf, mime: info.mime, ext: info.ext }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-outpaint-'))
  const inPath = path.join(tmpDir, `in.${info.ext}`)
  const outPath = path.join(tmpDir, 'out.png')
  try {
    fs.writeFileSync(inPath, imageBuf)
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-vf',
        `scale='min(${maxEdge},iw)':'min(${maxEdge},ih)':force_original_aspect_ratio=decrease`,
        outPath,
      ],
      { stdio: 'pipe' },
    )
    const resized = fs.readFileSync(outPath)
    return { buf: resized, mime: 'image/png', ext: 'png' }
  } catch (err) {
    console.warn(
      `  warning: ffmpeg unavailable or resize failed (${err instanceof Error ? err.message : String(err)}); sending original image`,
    )
    return { buf: imageBuf, mime: info.mime, ext: info.ext }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function callOutpaintApi({
  apiBase,
  apiKey,
  model,
  imageBuf,
  mime,
  filename,
  prompt,
  size,
  timeoutMs,
}) {
  const form = new FormData()
  form.append('model', model)
  form.append('prompt', prompt)
  form.append('size', size)
  form.append('n', '1')
  form.append('response_format', 'b64_json')
  form.append('image', new Blob([imageBuf], { type: mime }), filename)

  const headers = {}
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const resp = await fetch(`${apiBase}/images/edits`, {
    method: 'POST',
    headers,
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  })

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '')
    throw new Error(`Outpaint API HTTP ${resp.status}: ${errText.slice(0, 400)}`)
  }

  const data = await resp.json()
  const first = data?.data?.[0]
  if (first?.b64_json) {
    return Buffer.from(first.b64_json, 'base64')
  }
  if (first?.url) {
    const imgResp = await fetch(first.url)
    if (!imgResp.ok) throw new Error(`Failed to fetch generated image URL: HTTP ${imgResp.status}`)
    return Buffer.from(await imgResp.arrayBuffer())
  }
  throw new Error(`Unexpected API response: ${JSON.stringify(data).slice(0, 300)}`)
}

function buildOutpaintPrompt(item, targetOrientation) {
  const paletteHint =
    Array.isArray(item.palette) && item.palette.length > 0
      ? ` Strictly preserve the original color palette (${item.palette.join(', ')}), white balance, lighting temperature, saturation, and muted tonal contrast.`
      : ' Strictly preserve the exact original color palette, white balance, lighting temperature, saturation, and contrast.'
  const noDrift =
    ' Do not shift lighting warmer or add golden-hour sunset hues, extra contrast, or oversaturated colors.'

  if (targetOrientation === 'portrait') {
    return [
      `Seamlessly extend and outpaint this wallpaper image vertically into a tall 9:16 portrait mobile wallpaper.`,
      `Keep the original subject, lighting, mood, color palette, and photographic sharpness of "${item.title}" intact in the center.`,
      `Naturally extend the sky, top atmosphere, and foreground/bottom scenery with no text, no watermarks, no borders, and no hard seams.`,
      paletteHint + noDrift,
    ].join(' ')
  }
  return [
    `Seamlessly extend and outpaint this wallpaper image horizontally into a wide 16:9 landscape desktop wallpaper.`,
    `Keep the original subject, lighting, mood, color palette, and photographic sharpness of "${item.title}" intact in the center.`,
    `Naturally extend the left and right background environment with matching depth of field, no text, no watermarks, no borders, and no hard seams.`,
    paletteHint + noDrift,
  ].join(' ')
}

/**
 * Computes per-channel RGB mean and standard deviation using ffmpeg rawvideo output.
 */
function measureRgbStats(imgPath) {
  const raw = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      imgPath,
      '-vf',
      'scale=160:160:force_original_aspect_ratio=decrease',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  )
  const count = Math.floor(raw.length / 3)
  if (count === 0) return null
  let sr = 0,
    sg = 0,
    sb = 0
  for (let i = 0; i < count * 3; i += 3) {
    sr += raw[i]
    sg += raw[i + 1]
    sb += raw[i + 2]
  }
  const mr = sr / count
  const mg = sg / count
  const mb = sb / count
  let vr = 0,
    vg = 0,
    vb = 0
  for (let i = 0; i < count * 3; i += 3) {
    vr += (raw[i] - mr) ** 2
    vg += (raw[i + 1] - mg) ** 2
    vb += (raw[i + 2] - mb) ** 2
  }
  return {
    mean: [mr, mg, mb],
    std: [Math.sqrt(vr / count) || 1, Math.sqrt(vg / count) || 1, Math.sqrt(vb / count) || 1],
  }
}

/**
 * Applies a gentle per-channel mean/std color match (Reinhard-style in RGB) so the
 * outpainted image matches the original's white balance, mood, and contrast, then
 * upscales cleanly to the target display resolution (Lanczos + subtle unsharp).
 */
function colorMatchAndUpscale(outBytes, refBytes, refExt, targetW, targetH) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-grade-'))
  const refPath = path.join(tmpDir, `ref.${refExt}`)
  const outPath = path.join(tmpDir, 'out.png')
  const finalPath = path.join(tmpDir, 'final.png')
  try {
    fs.writeFileSync(refPath, refBytes)
    fs.writeFileSync(outPath, outBytes)
    const refStats = measureRgbStats(refPath)
    const outStats = measureRgbStats(outPath)

    const filters = []
    if (refStats && outStats) {
      // Blend 75% toward reference mean/std with clamped slope so highlights never clip.
      const blend = 0.75
      const eq = ['r', 'g', 'b'].map((ch, idx) => {
        const rawSlope = refStats.std[idx] / outStats.std[idx]
        const slope = Math.max(0.75, Math.min(1.3, 1 + (rawSlope - 1) * blend))
        const targetMean = outStats.mean[idx] + (refStats.mean[idx] - outStats.mean[idx]) * blend
        const offset = targetMean - slope * outStats.mean[idx]
        return `${ch}='clip(${slope.toFixed(4)}*val+${offset.toFixed(2)},0,255)'`
      })
      filters.push(`lutrgb=${eq.join(':')}`)
    }
    filters.push(`scale=${targetW}:${targetH}:flags=lanczos`)
    filters.push('cas=strength=0.45')

    execFileSync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', outPath, '-vf', filters.join(','), finalPath],
      { stdio: 'pipe' },
    )
    return fs.readFileSync(finalPath)
  } catch (err) {
    console.warn(
      `  warning: color-match/upscale skipped (${err instanceof Error ? err.message : String(err)})`,
    )
    return outBytes
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

/**
 * Backdrop colour beside each row of an RGB frame, from its outermost columns. From
 * the row where the subject reaches the edge, the backdrop seen above is carried down.
 */
function backdropColumn(rgb, width, height, fromRight, hold) {
  const rows = []
  let backdrop = null
  let covered = false
  for (let y = 0; y < height; y++) {
    const sum = [0, 0, 0]
    for (let i = 0; i < 6; i++) {
      const at = (y * width + (fromRight ? width - 1 - i : i)) * 3
      for (let c = 0; c < 3; c++) sum[c] += rgb[at + c] / 6
    }
    if (!backdrop || !hold) {
      backdrop = sum
    } else if (!covered) {
      covered = Math.hypot(...sum.map((v, c) => v - backdrop[c])) >= 14
      // Follow the gradient slowly, so a soft subject edge cannot drag the colour along.
      if (!covered) backdrop = backdrop.map((v, c) => v * 0.8 + sum[c] * 0.2)
    }
    rows.push(backdrop)
  }
  // Average neighbouring rows so grain does not turn into stripes. Following rows keep
  // a narrow window, so a wall-to-floor edge stays sharp.
  const radius = hold ? 12 : 1
  return rows.map((_, y) => {
    const near = rows.slice(Math.max(0, y - radius), y + radius + 1)
    return [0, 1, 2].map((c) => near.reduce((total, row) => total + row[c], 0) / near.length)
  })
}

/** Centres a full-height frame on a wider canvas and continues the backdrop on both sides. */
function extendBackdrop(rgb, width, height, targetW, hold) {
  const x = Math.floor((targetW - width) / 2)
  const left = backdropColumn(rgb, width, height, false, hold)
  const right = backdropColumn(rgb, width, height, true, hold)
  const out = Buffer.alloc(targetW * height * 3)
  const feather = 96
  for (let y = 0; y < height; y++) {
    for (let tx = 0; tx < targetW; tx++) {
      const sx = tx - x
      const side = tx < targetW / 2 ? left[y] : right[y]
      const inside = sx >= 0 && sx < width
      const alpha = inside ? Math.min(1, Math.min(sx, width - 1 - sx) / feather) : 0
      // Ordered half-step dither hides 8-bit banding in the flat areas.
      const dither = ((tx * 7 + y * 13) % 8) / 8 - 0.5
      for (let c = 0; c < 3; c++) {
        const front = inside ? rgb[(y * width + sx) * 3 + c] : 0
        const value = inside ? front * alpha + side[c] * (1 - alpha) : side[c]
        out[(y * targetW + tx) * 3 + c] = Math.max(0, Math.min(255, Math.round(value + dither)))
      }
    }
  }
  return out
}

/**
 * Builds the opposite orientation from the original's own pixels, never upscaling.
 * The image model only renders ~1024px, so stretching its output to 1080p looks
 * blurry; whenever the original is large enough we don't need the model at all.
 *
 * framing 'crop' (default): cover-crop, positioned by `focus` (0..1 on each axis).
 * framing 'fit': keep the whole original and extend its plain backdrop outwards,
 * for studio subjects that a crop would cut off.
 * framing 'extend': like 'fit' on wide targets, but every row continues its own edge
 * colour (scenes with plain walls and floors). Tall targets are cropped.
 *
 * Returns null when the original is too small (caller falls back to outpainting).
 */
function renderFromNative(origBytes, info, targetW, targetH, framing = 'crop', focus = {}) {
  const fit = framing === 'fit' || (framing === 'extend' && targetW > targetH)
  const ratio = fit
    ? Math.min(targetW / info.width, targetH / info.height)
    : Math.max(targetW / info.width, targetH / info.height)
  if (!(ratio > 0 && ratio <= 1)) return null

  const clamp = (v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5))
  const size = `${targetW}:${targetH}`
  let filters
  if (fit) {
    const even = (n) => Math.round(n / 2) * 2
    const w = Math.min(targetW, even(info.width * ratio))
    const h = Math.min(targetH, even(info.height * ratio))
    const x = Math.floor((targetW - w) / 2)
    const y = Math.floor((targetH - h) / 2)
    const feather = []
    if (x > 0) feather.push('min(X,W-1-X)/64')
    if (y > 0) feather.push('min(Y,H-1-Y)/64')
    const alpha = feather.length ? `255*min(1,${feather.join(',')})` : '255'
    filters =
      `[0:v]scale=${w}:${h}:flags=lanczos,format=gbrp,split[fg][bg];` +
      `[bg]pad=${size}:${x}:${y},fillborders=left=${x}:right=${targetW - w - x}:` +
      `top=${y}:bottom=${targetH - h - y}:mode=smear,gblur=sigma=40:sigmaV=160:steps=3[back];` +
      `[fg]format=gbrap,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alpha}'[front];` +
      `[back][front]overlay=${x}:${y}:format=gbrp,format=rgb24`
  } else {
    filters =
      `[0:v]scale=${size}:force_original_aspect_ratio=increase:flags=lanczos,` +
      `crop=${size}:(iw-ow)*${clamp(focus.x)}:(ih-oh)*${clamp(focus.y)},format=rgb24`
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-native-'))
  const inPath = path.join(tmpDir, `in.${info.ext}`)
  const outPath = path.join(tmpDir, 'out.png')
  try {
    fs.writeFileSync(inPath, origBytes)
    const w = Math.round((info.width * ratio) / 2) * 2
    if (fit && ratio === targetH / info.height && w < targetW) {
      // Pillarboxed: extend the backdrop sideways row by row.
      const frame = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          inPath,
          '-vf',
          `scale=${w}:${targetH}:flags=lanczos`,
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          '-',
        ],
        { maxBuffer: 32 * 1024 * 1024 },
      )
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-v',
          'error',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          '-s',
          size.replace(':', 'x'),
          '-i',
          '-',
          '-frames:v',
          '1',
          outPath,
        ],
        {
          input: extendBackdrop(frame, w, targetH, targetW, framing === 'fit'),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
      return fs.readFileSync(outPath)
    }
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        inPath,
        '-filter_complex',
        filters,
        '-frames:v',
        '1',
        outPath,
      ],
      { stdio: 'pipe' },
    )
    return fs.readFileSync(outPath)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const apiKey = process.env.RUNE_API_KEY || ''
  const { name, file, assetDir } = resolveRegistryFile(opts.registry)

  if (!fs.existsSync(file)) {
    throw new Error(`Registry file not found: ${file}`)
  }

  const registry = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(registry.items)) {
    throw new Error(`Registry JSON missing "items" array: ${file}`)
  }

  if (!opts.dryRun) {
    fs.mkdirSync(assetDir, { recursive: true })
  }

  const targets = opts.id ? registry.items.filter((i) => i.id === opts.id) : registry.items
  if (targets.length === 0) {
    console.log(
      `No matching items found for registry "${name}"${opts.id ? ` id="${opts.id}"` : ''}.`,
    )
    return
  }

  if (!opts.dryRun && !opts.downloadOnly && !apiKey) {
    console.warn('Warning: RUNE_API_KEY is not set. Proceeding without Authorization header.')
  }

  let updated = false
  for (const item of targets) {
    console.log(`\n[${name}] ${item.id} — "${item.title}"`)
    const existingVariants = { ...item.variants }
    const nativeHint = classifyOrientation(0, 0, item.dimensions)

    if (opts.dryRun) {
      console.log(`  native: ${nativeHint}, would ensure: landscape & portrait in store/${name}/`)
      console.log(`  model: ${opts.model}, endpoint: ${opts.apiBase}/images/edits`)
      continue
    }

    // 1. Download/read original and save native variant locally into root store/<name>/
    const sourceUrl = item.url
    const origBytes = await loadSourceBytes(sourceUrl, assetDir)
    const info = detectImageSize(origBytes)
    const nativeOri = classifyOrientation(info.width, info.height, item.dimensions)
    const targetOri = nativeOri === 'landscape' ? 'portrait' : 'landscape'

    const nativeFilename = `${item.id}-${nativeOri}.${info.ext}`
    const nativeDiskPath = path.join(assetDir, nativeFilename)

    if (opts.overwrite || !fs.existsSync(nativeDiskPath)) {
      fs.writeFileSync(nativeDiskPath, origBytes)
      console.log(`  saved native (${nativeOri}): ${nativeDiskPath} (${info.width}×${info.height})`)
    } else {
      console.log(`  cached native (${nativeOri}): ${nativeDiskPath}`)
    }

    existingVariants[nativeOri] = nativeDiskPath
    item.url = nativeDiskPath
    if (info.width > 0 && info.height > 0) {
      item.dimensions = `${info.width}×${info.height}`
    }
    updated = true

    if (opts.downloadOnly) {
      item.orientation =
        existingVariants.landscape && existingVariants.portrait ? 'universal' : nativeOri
      item.variants = existingVariants
      continue
    }

    // 2. Derive the opposite orientation from native pixels when there are enough
    const targetW = targetOri === 'portrait' ? 1080 : 1920
    const targetH = targetOri === 'portrait' ? 1920 : 1080
    const nativeBytes = renderFromNative(
      origBytes,
      info,
      targetW,
      targetH,
      item.framing,
      item.focus,
    )
    // A square original fits neither screen, so it gets a wide version as well.
    if (info.width > 0 && info.width === info.height) {
      const wide = renderFromNative(origBytes, info, 1920, 1080, item.framing, item.focus)
      if (wide) {
        const widePath = path.join(assetDir, `${item.id}-landscape-native.png`)
        fs.writeFileSync(widePath, wide)
        console.log(`  saved from native pixels (landscape, square source): ${widePath}`)
        existingVariants.landscape = widePath
      }
    }
    if (nativeBytes) {
      const cropPath = path.join(assetDir, `${item.id}-${targetOri}-native.png`)
      fs.writeFileSync(cropPath, nativeBytes)
      console.log(
        `  saved from native pixels (${targetOri}, ${item.framing || 'crop'}): ${cropPath}`,
      )
      existingVariants[targetOri] = cropPath
      item.variants = existingVariants
      item.orientation = 'universal'
      continue
    }

    // 3. Original too small: outpaint the missing orientation
    const targetFilename = `${item.id}-${targetOri}.png`
    const targetDiskPath = path.join(assetDir, targetFilename)

    if (!opts.overwrite && fs.existsSync(targetDiskPath) && fs.statSync(targetDiskPath).size > 0) {
      console.log(`  cached outpaint (${targetOri}): ${targetDiskPath}`)
      existingVariants[targetOri] = targetDiskPath
    } else {
      const size = targetOri === 'portrait' ? opts.portraitSize : opts.landscapeSize
      const prompt = buildOutpaintPrompt(item, targetOri)
      const apiInput = await prepareInputForApi(origBytes, info, opts.inputMaxEdge)
      console.log(`  outpainting ${nativeOri} -> ${targetOri} (${size}) via ${opts.model}...`)
      const rawOutBytes = await callOutpaintApi({
        apiBase: opts.apiBase,
        apiKey,
        model: opts.model,
        imageBuf: apiInput.buf,
        mime: apiInput.mime,
        filename: `${item.id}-in.${apiInput.ext}`,
        prompt,
        size,
        timeoutMs: opts.timeoutMs,
      })
      console.log(`  color-matching to original palette & upscaling to ${targetW}×${targetH}...`)
      const outBytes = colorMatchAndUpscale(rawOutBytes, origBytes, info.ext, targetW, targetH)
      fs.writeFileSync(targetDiskPath, outBytes)
      const outInfo = detectImageSize(outBytes)
      console.log(
        `  saved outpaint (${targetOri}): ${targetDiskPath} (${outInfo.width}×${outInfo.height})`,
      )
      existingVariants[targetOri] = targetDiskPath
    }

    item.variants = existingVariants
    item.orientation =
      existingVariants.landscape && existingVariants.portrait ? 'universal' : nativeOri
    updated = true
  }

  if (updated && !opts.dryRun) {
    registry.updatedAt = new Date().toISOString()
    fs.writeFileSync(file, JSON.stringify(registry, null, 2) + '\n', 'utf8')
    console.log(`\nUpdated registry: ${file}`)
  }
}

main().catch((err) => {
  console.error(`\nOutpaint pipeline failed: ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})