/** Checks finished art and loops. Every check is about something that would be seen. */
import { SCALE, clumping, localContrast } from './draw.mjs'
import { toLab } from './palette.mjs'
import { boxIn } from './views.mjs'

/** How often each pixel changes over the loop, from 0 to 1. */
export function motionMap(frame, count, size) {
  const map = new Float32Array(size)
  let last = frame(count - 1)
  for (let i = 0; i < count; i++) {
    const now = frame(i)
    for (let p = 0; p < size; p++) if (now[p] !== last[p]) map[p] += 1 / count
    last = now
  }
  return map
}

/** Share of the picture that may change from one picture to the next, in percent. */
const [LEAST, MOST] = [0.02, 18]

const same = (a, b) => a.every((v, i) => v === b[i])

/**
 * @param piece   see `animate.mjs`
 * @param frame   the finished frames
 * @param quiet   the same frames without what flies over the scene
 * @returns { problems, report }
 */
export function checkLoop(piece, frame, quiet, count) {
  const { pixels, palette, layers, effects, rest } = piece
  const size = pixels.length
  const problems = []
  if (!same(frame(0), frame(count))) problems.push('the loop does not close')
  for (let i = 0; i < count; i += 7)
    if (frame(i).some((c) => c >= palette.size)) problems.push(`colours outside the palette`)

  // Water that always falls has its streaks at the first moment too.
  const falling = effects.filter((e) => e.always).map((e) => layers[e.layer])
  const begins = quiet(0).every((v, i) => v === pixels[i] || falling.some((mask) => mask[i]))
  if (rest && !begins) problems.push('it does not begin with the still')

  const map = motionMap(quiet, count, size)
  const moving = new Set(effects.map((e) => e.layer).filter(Boolean))
  const report = { colors: palette.size, moving: {} }
  for (const [name, mask] of Object.entries(layers)) {
    let area = 0
    let moved = 0
    mask.forEach((on, i) => {
      area += on
      if (on && map[i] > 0) moved++
    })
    if (!area) {
      problems.push(`the layer "${name}" is empty`)
      continue
    }
    if (!moving.has(name)) continue
    report.moving[name] = Math.round((100 * moved) / area)
    if (moved < area * 0.05) problems.push(`"${name}" hardly moves`)
  }
  // Moving parts may cross their own outline by a few pixels, and nothing else may change.
  const { width: w } = piece
  let stray = 0
  const near = (i) => {
    for (let j = -6; j <= 6; j++)
      for (let k = -6; k <= 6; k++)
        for (const name of moving) if (layers[name][i + j * w + k]) return true
    return false
  }
  for (let i = 0; i < size; i++) if (map[i] > 0 && !near(i)) stray++
  if (stray) problems.push(`${stray} pixels move outside the moving parts`)
  let still = 0
  for (const v of map) if (v === 0) still++
  report.still = Math.round((100 * still) / size)
  // What people see: a scene that breathes, not a picture that crawls or seems to hang.
  const step = (100 * map.reduce((sum, v) => sum + v, 0)) / size
  report.step = `${step.toFixed(1)}%`
  if (step > MOST) problems.push(`${step.toFixed(0)}% changes with every picture: too restless`)
  if (step < LEAST) problems.push(`only ${step.toFixed(3)}% changes with every picture`)
  return { problems, report }
}

/** Whether the saved video still shows the same pixels after compression. */
export function checkVideo(decoded, frame, palette) {
  let off = 0
  let worst = 0
  let count = 0
  decoded.forEach((data, n) => {
    if (n % 5) return
    const wanted = frame(n)
    for (let i = 0; i < wanted.length; i++) {
      const color = palette.rgb[wanted[i]]
      const d = Math.max(...color.map((v, c) => Math.abs(v - data[i * 3 + c])))
      if (d > 24) off++
      worst = Math.max(worst, d)
      count++
    }
  })
  const share = (100 * off) / count
  const problems = share > 1 ? [`${share.toFixed(1)}% of the pixels lost their colour`] : []
  return { problems, report: { blurred: `${share.toFixed(2)}%`, worst } }
}

/** Whether a saved video of RGB pictures still shows them, and all of them. */
export function checkClose(decoded, frames) {
  let off = 0
  let count = 0
  decoded.forEach((data, n) => {
    if (n % 5) return
    for (let i = 0; i < data.length; i++, count++) if (Math.abs(data[i] - frames[n][i]) > 24) off++
  })
  const share = (100 * off) / count
  const problems = share > 1 ? [`${share.toFixed(1)}% of the pixels lost their colour`] : []
  return { problems, blurred: `${share.toFixed(2)}%` }
}

/** Mean colour of `cols` × `rows` equal parts of a picture. */
function overview({ width, height, data }, cols, rows) {
  const out = new Float64Array(cols * rows * 3)
  const count = new Uint32Array(cols * rows)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const to = Math.floor((y * rows) / height) * cols + Math.floor((x * cols) / width)
      count[to]++
      for (let c = 0; c < 3; c++) out[to * 3 + c] += data[(y * width + x) * 3 + c]
    }
  return out.map((v, i) => v / count[Math.floor(i / 3)])
}

/**
 * What makes art look drawn, measured on the art grid. The limits are around what a piece by
 * hand has that people like: rich fine texture, but few loose pixels and no harsh contrast.
 */
const LIMITS = {
  contrast: [0.02, 0.085],
  loose: [0, 0.13],
  cluster: [4, 60],
  hard: [0, 0.17],
}

/**
 * Whether every painted shape shows the same scene, by its colours in 16 × 9 parts.
 * @param own size of the scene
 */
export function checkSameScene(arts, palette, own) {
  const [first, ...rest] = Object.entries(arts).map(([aspect, { width, height, pixels }]) => {
    const box = boxIn(own, { width: width * SCALE, height: height * SCALE })
    const [x0, y0] = [Math.round(box.x), Math.round(box.y)]
    const [w, h] = [Math.floor(box.width), Math.floor(box.height)]
    const data = new Uint8Array(w * h * 3)
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        data.set(palette.rgb[pixels[(y + y0) * width + x + x0]], (y * w + x) * 3)
    return { aspect, parts: overview({ width: w, height: h, data }, 16, 9) }
  })
  return rest.flatMap(({ aspect, parts }) => {
    const off = parts.reduce((sum, v, i) => sum + Math.abs(v - first.parts[i]), 0) / parts.length
    return off > 8 ? [`${aspect} does not show the same scene as ${first.aspect}`] : []
  })
}

/** @returns contrast in small areas, loose pixels, mean patch size and hard edges */
function measureArt({ width: w, height: h, pixels }, palette) {
  const light = Float32Array.from(pixels, (c) => palette.lab[c][0])
  const near = (a, b) => {
    if (a === b) return true
    const [p, q] = [palette.lab[a], palette.lab[b]]
    return (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 < 0.0001
  }
  const seen = new Uint8Array(w * h)
  let [patches, loose, hard, edges] = [0, 0, 0, 0]
  for (let start = 0; start < pixels.length; start++) {
    if (seen[start]) continue
    const patch = [start]
    seen[start] = 1
    for (let i = 0; i < patch.length; i++) {
      const at = patch[i]
      const x = at % w
      for (const to of [x > 0 ? at - 1 : -1, x < w - 1 ? at + 1 : -1, at - w, at + w]) {
        if (to < 0 || to >= pixels.length || seen[to] || !near(pixels[at], pixels[to])) continue
        seen[to] = 1
        patch.push(to)
      }
    }
    patches++
    if (patch.length === 1) loose++
  }
  for (let y = 0; y < h - 1; y++)
    for (let x = 0; x < w - 1; x++, edges += 2) {
      const i = y * w + x
      if (Math.abs(light[i] - light[i + 1]) > 0.08) hard++
      if (Math.abs(light[i] - light[i + w]) > 0.08) hard++
    }
  return {
    contrast: localContrast(light, w, h),
    loose: loose / pixels.length,
    cluster: pixels.length / patches,
    hard: hard / edges,
  }
}

/** Fine detail of a picture on the grid of its art. */
function detailOf(image, width, height) {
  const parts = overview(image, width, height)
  const light = new Float32Array(width * height)
  for (let i = 0; i < light.length; i++) light[i] = toLab(...parts.slice(i * 3, i * 3 + 3))[0]
  return localContrast(light, width, height)
}

/**
 * The limits for one picture. Where the picture itself is plain, such as a wall or a studio
 * backdrop, its art may be plain too: it only has to keep the detail that is there.
 */
function limitsFor(image, { width, height }, contrast) {
  const own = detailOf(image, width, height)
  const [least, most] = LIMITS.contrast
  const kept = contrast >= own * 0.8
  return {
    ...LIMITS,
    contrast: [Math.min(least, own * 0.7), Math.max(most, own * 1.2)],
    cluster: [LIMITS.cluster[0], kept ? Infinity : LIMITS.cluster[1]],
  }
}

const lightOf = (parts) =>
  Float32Array.from(
    { length: parts.length / 3 },
    (_, i) => toLab(...parts.slice(i * 3, i * 3 + 3))[0],
  )

/**
 * Whether a repainted picture was really drawn, or is still the photo, only sharper. Then the
 * wording or the seed has to change; no later step can make up for it. Sharpened photos have at
 * most 1.15 times the share of detail in clumps that the photo has, most drawn ones 1.3 or more.
 * Drawings full of small things (drops, masonry, stars) have less too, so this only says: look.
 */
export function checkDrawn(painted, photo) {
  const [w, h] = [photo.width >> 1, photo.height >> 1]
  const [light, own] = [painted, photo].map((image) => lightOf(overview(image, w, h)))
  // A picture that is plain all over has nothing to draw in clumps.
  if (localContrast(own, w, h) < 0.015) return { problems: [] }
  const clumps = clumping(light, w, h) / clumping(own, w, h)
  const problems =
    clumps < 1.22 ? ['it may still be a photo, not drawn; if so, change its prompt or seed'] : []
  return { problems, clumps: +clumps.toFixed(2) }
}

/** Whether a drawn shape is good enough, and still the whole picture `image`. */
export function checkArt(art, palette, image) {
  const found = measureArt(art, palette)
  const problems = Object.entries(limitsFor(image, art, found.contrast))
    .filter(([name, [low, high]]) => !(found[name] >= low && found[name] <= high))
    .map(([name, limits]) => `"${name}" is ${found[name].toFixed(3)}, not ${limits.join(' to ')}`)
  const { width, height, pixels } = art
  if (Math.abs(width / height / (image.width / image.height) - 1) > 0.01)
    problems.push('it does not have the shape of the picture')
  const data = new Uint8Array(pixels.length * 3)
  pixels.forEach((c, i) => data.set(palette.rgb[c], i * 3))
  const [cols, rows] = width >= height ? [32, 18] : [18, 40]
  const [a, b] = [overview(image, cols, rows), overview({ width, height, data }, cols, rows)]
  const off = a.map((v, i) => Math.abs(v - b[i]))
  const mean = off.reduce((sum, v) => sum + v, 0) / off.length
  const worst = Math.max(...off)
  if (mean > 10 || worst > 50) problems.push('it does not look like the picture any more')
  const report = Object.fromEntries(Object.entries(found).map(([k, v]) => [k, +v.toFixed(3)]))
  return {
    problems,
    report: { ...report, difference: `${mean.toFixed(1)}, at most ${worst.toFixed(0)}` },
  }
}