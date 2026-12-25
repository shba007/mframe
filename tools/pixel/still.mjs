/** Reads the saved pixel art of a wallpaper back, exactly, so that it can be set in motion. */
import fs from 'node:fs'
import { originalOf } from '../lib/collections.mjs'
import { decodeImage } from '../lib/raster.mjs'
import { SCALE } from './draw.mjs'
import { Palette, toLab } from './palette.mjs'
import { PAINTED, cutArt, planViews } from './views.mjs'

/** Every art pixel as one colour number, or a problem if it is not on the art grid. */
export function readArt({ width, height, data }, numbers) {
  const [w, h] = [width / SCALE, height / SCALE]
  if (!Number.isInteger(w) || !Number.isInteger(h)) throw new Error('it is not on the art grid')
  const pixels = new Uint32Array(w * h)
  const colorAt = (x, y) => {
    const i = (y * width + x) * 3
    return (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
  }
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const color = colorAt(x * SCALE, y * SCALE)
      for (let n = 1; n < SCALE * SCALE; n++)
        if (colorAt(x * SCALE + (n % SCALE), y * SCALE + Math.floor(n / SCALE)) !== color)
          throw new Error('it is not on the art grid; draw it again with "pixel.mjs still"')
      pixels[y * w + x] = color
      numbers.add(color)
    }
  return { width: w, height: h, pixels }
}

const load = (file) => decodeImage(fs.readFileSync(file))

/** @returns the piece as `drawPiece` returns it, and its saved stills by shape */
export function readStills(item) {
  const colors = new Set()
  const pictures = {}
  const arts = {}
  const stills = {}
  for (const v of item.variations)
    if (v.motion === 'static' && v.style === 'pixel') stills[v.aspect] = v.url
  for (const aspect of Object.keys(PAINTED)) {
    if (!stills[aspect]) continue
    pictures[aspect] = load(stills[aspect])
    const { width, height } = PAINTED[aspect]
    if (pictures[aspect].width !== width || pictures[aspect].height !== height)
      throw new Error(`its ${aspect} pixel art is not ${width}×${height}; draw it again first`)
    arts[aspect] = readArt(pictures[aspect], colors)
  }
  if (!Object.keys(arts).length) throw new Error('it has no pixel art yet; run "still" first')
  if (colors.size > 256)
    throw new Error(`its pixel art has ${colors.size} colours, not 256 at most`)
  const rgb = [...colors].map((c) => [c >> 16, (c >> 8) & 255, c & 255])
  const palette = new Palette(rgb.toSorted((p, q) => toLab(...p)[0] - toLab(...q)[0]))
  const number = new Map(palette.rgb.map(([r, g, b], i) => [(r << 16) | (g << 8) | b, i]))
  for (const art of Object.values(arts))
    art.pixels = Uint8Array.from(art.pixels, (color) => number.get(color))

  const { width, height } = originalOf(item) ?? PAINTED['16:9']
  const own = { width, height }
  const aspects = Object.keys(stills)
  // The other shapes must be parts of these, or the video would jump away from its still.
  for (const { aspect, from, cut } of planViews(own, aspects, Object.keys(arts))) {
    if (aspect === from) continue
    const saved = readArt(load(stills[aspect]), new Set())
    const part = cutArt(arts[from].pixels, arts[from].width, cut)
    const same =
      saved.pixels.length === part.length && saved.pixels.every((c, i) => number.get(c) === part[i])
    if (!same) throw new Error(`its ${aspect} is another drawing than its ${from}; draw it again`)
  }
  return { pictures, own, palette, arts, stills, aspects }
}