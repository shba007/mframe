/** A small set of colours for the whole piece, compared the way eyes see them (OKLab). */
import { random } from './random.mjs'

const linear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const gamma = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)

export function toLab(r, g, b) {
  const [R, G, B] = [linear(r / 255), linear(g / 255), linear(b / 255)]
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B)
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B)
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

export function toRgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => Math.round(255 * gamma(Math.max(0, Math.min(1, v)))))
}

// A wrong hue is seen sooner than a slightly wrong lightness, so hue counts more.
const HUE = 1.8
const distance = (p, q) =>
  (p[0] - q[0]) ** 2 + HUE * HUE * ((p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2)

export function parseHex(hex) {
  const [, digits] = /^#([0-9a-f]{6})$/i.exec(hex) ?? []
  if (!digits) throw new Error(`Bad colour "${hex}"; write it as #rrggbb`)
  return [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16))
}

export class Palette {
  constructor(colors) {
    this.rgb = colors
    this.lab = colors.map((c) => toLab(...c))
    this.cache = new Map()
  }

  get size() {
    return this.rgb.length
  }

  nearestLab(lab) {
    let best = 0
    for (let i = 1; i < this.lab.length; i++)
      if (distance(lab, this.lab[i]) < distance(lab, this.lab[best])) best = i
    return best
  }

  nearest(r, g, b) {
    const key = (r << 16) | (g << 8) | b
    let index = this.cache.get(key)
    if (index === undefined) this.cache.set(key, (index = this.nearestLab(toLab(r, g, b))))
    return index
  }

  /** For every colour, the palette's own colour closest to mixing in `amount` of another. */
  blend(rgb, amount) {
    const to = toLab(...rgb)
    const mix = (lab) => lab.map((v, i) => v + (to[i] - v) * amount)
    return Uint8Array.from(this.lab, (lab) => this.nearestLab(mix(lab)))
  }

  /** For every colour, one that is lighter (or darker) by `step`, of the same hue. */
  shade(step) {
    return Uint8Array.from(this.lab, ([L, a, b], i) => {
      let best = i
      let score = Infinity
      this.lab.forEach((lab, j) => {
        const gained = (lab[0] - L) / step
        if (gained < 0.3 || gained > 2.2) return
        const s = Math.abs(gained - 1) * Math.abs(step) + 2.5 * Math.hypot(lab[1] - a, lab[2] - b)
        if (s < score) [best, score] = [j, s]
      })
      return score < 0.16 ? best : i
    })
  }
}

/**
 * Picks `count` colours for pictures of `{ data }` RGB pixels, dark to light. `area` says how
 * much the size of an area counts: 0.5 favours small lit things, 0.7 gives a sky more tones.
 */
export function buildPalette(images, count, seed = 1, keep = [], area = 0.5) {
  // Counting colours in coarse steps.
  const seen = new Map()
  for (const { data } of images)
    for (let i = 0; i < data.length; i += 3) {
      const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3)
      const cell = seen.get(key) ?? [0, 0, 0, 0]
      for (let c = 0; c < 3; c++) cell[c] += data[i + c]
      cell[3]++
      seen.set(key, cell)
    }
  const points = [...seen.values()].map(([r, g, b, n]) => ({
    lab: toLab(r / n, g / n, b / n),
    weight: n ** area,
  }))
  const fixed = keep.map((hex) => toLab(...parseHex(hex)))
  const next = random(seed)
  const centers = [...fixed]
  const far = points.map((p) => Math.min(1, ...fixed.map((c) => distance(p.lab, c))))
  while (centers.length < Math.min(count, points.length)) {
    let at = next() * points.reduce((sum, p, i) => sum + p.weight * far[i], 0)
    let chosen = points.findIndex((p, i) => (at -= p.weight * far[i]) <= 0)
    if (chosen < 0) chosen = points.length - 1
    centers.push(points[chosen].lab)
    points.forEach((p, i) => (far[i] = Math.min(far[i], distance(p.lab, points[chosen].lab))))
  }
  for (let round = 0; round < 24; round++) {
    const sums = centers.map(() => [0, 0, 0, 0])
    for (const { lab, weight } of points) {
      let best = 0
      for (let i = 1; i < centers.length; i++)
        if (distance(lab, centers[i]) < distance(lab, centers[best])) best = i
      for (let c = 0; c < 3; c++) sums[best][c] += lab[c] * weight
      sums[best][3] += weight
    }
    sums.forEach(([L, a, b, w], i) => {
      if (w && i >= fixed.length) centers[i] = [L / w, a / w, b / w]
    })
  }
  const unique = new Map(centers.map((lab) => [toRgb(lab).join(), lab]))
  return new Palette([...unique.values()].toSorted((p, q) => p[0] - q[0]).map(toRgb))
}