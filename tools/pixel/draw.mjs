/**
 * Draws a picture on a fine art grid. Texture stays, because fine texture in many close tones
 * is what makes a scene look drawn by hand; only noise goes. A repainted picture gives the
 * texture, and the picture it was made from always gives the colours and the light.
 */
import { resizeImage } from '../lib/raster.mjs'
import { buildPalette, toLab, toRgb } from './palette.mjs'
import { flatten, removeSpecks, toGrid } from './pixelize.mjs'

/** Screen pixels per art pixel, the same in every shape and every piece. */
export const SCALE = 2

export const DEFAULTS = {
  colors: 192,
  /** How much large areas count when the colours are chosen. */
  area: 0.7,
  /** How far tones next to each other are evened out. More makes larger patches. */
  even: 0.03,
  /** What differs more than this from its surroundings is not evened out. */
  keep: 0.03,
  /** Single pixels that differ less than this from what is around them go. */
  specks: 0.055,
  /** Patches of fewer pixels than this join the colour around them, unless they stand out. */
  smallest: 3,
  /** Mean light and dark within a small area. Higher looks harsh, lower looks empty. */
  contrast: 0.055,
  seed: 1,
}

const toPlanes = ({ data }) => {
  const count = data.length / 3
  const planes = [0, 1, 2].map(() => new Float32Array(count))
  const known = new Map()
  for (let i = 0; i < count; i++) {
    const [r, g, b] = [data[i * 3], data[i * 3 + 1], data[i * 3 + 2]]
    const key = (r << 16) | (g << 8) | b
    let lab = known.get(key)
    if (!lab) known.set(key, (lab = toLab(r, g, b)))
    for (let c = 0; c < 3; c++) planes[c][i] = lab[c]
  }
  return planes
}

const toBytes = (planes) => {
  const out = Buffer.allocUnsafe(planes[0].length * 3)
  for (let i = 0; i < planes[0].length; i++)
    out.set(toRgb([planes[0][i], planes[1][i], planes[2][i]]), i * 3)
  return out
}

/** Mean of a square around every value, in one plane. */
export function soften(plane, w, h, radius) {
  const pass = (from, along, across, step, turn) => {
    const out = new Float32Array(from.length)
    for (let j = 0; j < across; j++) {
      let sum = 0
      let n = 0
      for (let i = 0; i < Math.min(radius, along); i++, n++) sum += from[j * turn + i * step]
      for (let i = 0; i < along; i++) {
        if (i + radius < along) {
          sum += from[j * turn + (i + radius) * step]
          n++
        }
        if (i - radius - 1 >= 0) {
          sum -= from[j * turn + (i - radius - 1) * step]
          n--
        }
        out[j * turn + i * step] = sum / n
      }
    }
    return out
  }
  return pass(pass(plane, w, h, 1, w), h, w, w, 1)
}

/** Mean spread of lightness in 16 × 16 squares: how much is going on in a small area. */
export function localContrast(plane, w, h) {
  let [sum, count] = [0, 0]
  for (let y = 0; y + 16 <= h; y += 16)
    for (let x = 0; x + 16 <= w; x += 16, count++) {
      let [a, b] = [0, 0]
      for (let j = 0; j < 16; j++)
        for (let i = 0; i < 16; i++) {
          const v = plane[(y + j) * w + x + i]
          a += v
          b += v * v
        }
      sum += Math.sqrt(Math.max(0, b / 256 - (a / 256) ** 2))
    }
  return sum / count
}

/** Means of `planes` over the neighbours that have the colour of the pixel itself in `guide`. */
function meanOfAlike([L, A, B], planes, trust, w, h, radius) {
  const step = Math.max(2, Math.round(radius / 5))
  // Every sample stands for the pixels around it, so skipping some leaves no pattern.
  const near = (plane) => soften(plane, w, h, step >> 1)
  const sure = near(trust)
  const ready = planes.map((plane) => near(plane.map((v, i) => v * trust[i])))
  const out = planes.map(() => new Float32Array(L.length))
  const row = new Float32Array(planes.length)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const at = y * w + x
      row.fill(0)
      let all = 0
      for (let j = -radius; j <= radius; j += step) {
        const v = y + j
        if (v < 0 || v >= h) continue
        for (let i = -radius; i <= radius; i += step) {
          const u = x + i
          if (u < 0 || u >= w) continue
          const to = v * w + u
          const far =
            ((L[to] - L[at]) ** 2 + 4 * ((A[to] - A[at]) ** 2 + (B[to] - B[at]) ** 2)) / 0.0081
          const weight = 1 / (1 + far * far)
          for (let c = 0; c < planes.length; c++) row[c] += ready[c][to] * weight
          all += sure[to] * weight
        }
      }
      for (let c = 0; c < planes.length; c++) out[c][at] = row[c] / all
    }
  return out
}

/** Low where two areas meet: a repainted edge is often a few pixels off, so it says nothing. */
function trustInside(pictures, w, h, radius) {
  const trust = new Float32Array(w * h).fill(1)
  for (const planes of pictures)
    planes.forEach((plane, c) => {
      const near = soften(plane, w, h, radius)
      const wide = soften(near, w, h, radius * 2)
      near.forEach((v, i) => (trust[i] /= 1 + ((v - wide[i]) / (c ? 0.008 : 0.02)) ** 4))
    })
  return trust.map((v) => Math.max(v, 0.0001))
}

/**
 * Puts the colours and the light of `source` under the fine detail of `painted`. The model
 * keeps every shape in place but makes woods greener and shadows blacker than they were.
 */
export function matchColors(painted, source, grid, contrast = DEFAULTS.contrast) {
  const { width: w, height: h } = grid
  const own = toPlanes(resizeImage(painted, w, h))
  const wanted = toPlanes(resizeImage(source, w, h))
  const off = own.map((plane, c) => plane.map((v, i) => wanted[c][i] - v))
  // Slightly soft, so that stars and twigs belong to what is around them.
  const size = Math.max(1, Math.round(w / 1100))
  const guide = own.map((plane) => soften(plane, w, h, size))
  const trust = trustInside([own, wanted], w, h, size * 2)
  const means = meanOfAlike(guide, [...off, ...own], trust, w, h, size * 15)
  const [shift, base] = [means.slice(0, 3), means.slice(3)]
  const mix = (share) =>
    own[0].map((v, i) =>
      Math.max(0, Math.min(1, base[0][i] + share * (v - base[0][i]) + shift[0][i])),
    )
  const most = Math.max(contrast, localContrast(wanted[0], w, h) * 1.15)
  let share = 1
  while (share > 0.55 && localContrast(mix(share), w, h) > most) share -= 0.05
  const planes = [
    mix(share),
    ...[1, 2].map((c) => own[c].map((v, i) => base[c][i] + 0.55 * (v - base[c][i]) + shift[c][i])),
  ]
  return { width: w, height: h, data: toBytes(planes) }
}

/** Evens out close tones next to each other, never across an edge. */
function evenOut([L, a, b], w, h, reach) {
  const out = [L, a, b].map((plane) => plane.slice())
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const at = y * w + x
      // Small steps count for more in the dark.
      const limit = (reach * (0.4 + 0.9 * L[at])) ** 2
      const sum = [0, 0, 0, 0]
      for (let j = Math.max(0, y - 2); j <= Math.min(h - 1, y + 2); j++)
        for (let i = Math.max(0, x - 2); i <= Math.min(w - 1, x + 2); i++) {
          const to = j * w + i
          const far =
            ((L[to] - L[at]) ** 2 + 3 * ((a[to] - a[at]) ** 2 + (b[to] - b[at]) ** 2)) / limit
          const weight = 1 / (1 + far * far)
          sum[0] += L[to] * weight
          sum[1] += a[to] * weight
          sum[2] += b[to] * weight
          sum[3] += weight
        }
      for (let c = 0; c < 3; c++) out[c][at] = sum[c] / sum[3]
    }
  return out
}

/** The picture on the art grid, before it gets its colours. */
export function prepare(image, grid, settings) {
  const { width, height } = grid
  const planes = toPlanes(resizeImage(image, width, height))
  const even = evenOut(evenOut(planes, width, height, settings.even), width, height, settings.even)
  // Stars, lit leaves and thin twigs are drawn on purpose, so they stay as they are.
  planes[0].forEach((v, i) => {
    if (Math.abs(v - even[0][i]) > settings.keep * (0.4 + 0.9 * v))
      for (let c = 0; c < 3; c++) even[c][i] = planes[c][i]
  })
  return { width, height, data: toBytes(even) }
}

/** One set of colours for every shape of a piece. */
export const chooseColors = (prepared, { colors, seed, keepColors, area }) =>
  buildPalette(prepared, colors, seed, keepColors, area)

/** @returns {{ width, height, pixels }} palette numbers */
export function drawArt(prepared, palette, { specks, smallest }) {
  const { width, height } = prepared
  const all = new Uint8Array(width * height).fill(1)
  let art = toGrid(prepared, 1, palette)
  art = removeSpecks(art, palette, specks)
  return smallest > 1
    ? keepStrong(art, flatten(art, all, palette, { smallest, merge: 0 }), palette)
    : art
}

/** Takes the tidied picture, but keeps small things that stand out, such as stars and leaves. */
function keepStrong(before, after, palette) {
  const pixels = after.pixels.map((c, i) => {
    const own = before.pixels[i]
    if (own === c) return c
    const [p, q] = [palette.lab[own], palette.lab[c]]
    return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) > 0.09 ? own : c
  })
  return { ...after, pixels }
}