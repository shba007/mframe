/**
 * What an artist does with light and a photo does not: shadows turn cool, lights turn warm,
 * detail is gathered into clumps, and a lamp in the dark has a glow. Works on OKLab planes.
 */
import { soften } from './soften.mjs'

const twice = (plane, w, h, radius) => soften(soften(plane, w, h, radius), w, h, radius)
const clamp = (v, low = 0, high = 1) => Math.max(low, Math.min(high, v))

/**
 * Moves contrast from single pixels into clumps of 4 to 16, where a leaf cluster is drawn.
 * Strong single pixels, such as stars, lit twigs and glints, stay.
 */
export function gather(L, w, h, amount) {
  if (!amount) return L
  const [near, wide] = [twice(L, w, h, 1), twice(L, w, h, 7)]
  return L.map((v, i) => {
    const single = v - near[i]
    const kept = Math.abs(single) > 0.12 ? 1 : 1 - 0.5 * amount
    return clamp(near[i] + single * kept + 0.35 * amount * (near[i] - wide[i]))
  })
}

/**
 * Turns what is darker than its surroundings a little blue, and what is lighter a little
 * yellow. Black shadows get some light and colour too. Grey pictures stay grey.
 */
export function shiftHues([light, a, b], w, h, amount) {
  if (!amount) return [light, a, b]
  const L = light.slice()
  const wide = twice(L, w, h, 12)
  const color = twice(
    L.map((_, i) => Math.hypot(a[i], b[i])),
    w,
    h,
    12,
  )
  const [A, B] = [a.slice(), b.slice()]
  for (let i = 0; i < L.length; i++) {
    const l = L[i]
    const much = amount * clamp(color[i] / 0.03)
    const local = clamp((L[i] - wide[i]) / 0.15, -1, 1)
    const dark = clamp((0.34 - L[i]) / 0.2)
    const cool = much * (Math.max(0, -local) * 0.014 + dark * 0.032)
    const warm = much * Math.max(0, local) * 0.012
    L[i] = l + amount * dark * 0.11
    A[i] += -0.35 * cool + 0.15 * warm
    B[i] += warm - cool
  }
  return [L, A, B]
}

/**
 * Gives a painted pixel that fell between two art pixels back to one of them: every pixel takes
 * the mean of the most even 2 × 2 square it is part of. Single bright dots stay.
 */
export function snapEdges(planes, w, h, amount) {
  if (!amount) return planes
  const [L] = planes
  const near = soften(L, w, h, 1)
  const out = planes.map((plane) => plane.slice())
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const at = y * w + x
      if (Math.abs(L[at] - near[at]) > 0.1) continue
      let best = Infinity
      let from = at
      for (const dy of [-1, 0])
        for (const dx of [-1, 0]) {
          const a = at + dy * w + dx
          const four = [a, a + 1, a + w, a + w + 1]
          let uneven = 0
          for (const plane of planes) {
            const mean = (plane[four[0]] + plane[four[1]] + plane[four[2]] + plane[four[3]]) / 4
            for (const i of four) uneven += (plane[i] - mean) ** 2
          }
          if (uneven < best) [best, from] = [uneven, a]
        }
      planes.forEach((plane, c) => {
        const mean = (plane[from] + plane[from + 1] + plane[from + w] + plane[from + w + 1]) / 4
        out[c][at] += amount * (mean - plane[at])
      })
    }
  return out
}

/** The darkest value within `radius`, in both directions. */
function darkest(plane, w, h, radius) {
  const along = (from, count, step, lines, next) => {
    const out = new Float32Array(from.length)
    for (let l = 0; l < lines; l++)
      for (let i = 0; i < count; i++) {
        let low = Infinity
        for (let j = Math.max(0, i - radius); j <= Math.min(count - 1, i + radius); j++)
          low = Math.min(low, from[l * next + j * step])
        out[l * next + i * step] = low
      }
    return out
  }
  return along(along(plane, w, 1, h, w), h, w, w, 1)
}

/**
 * Takes out dark lines that the model drew around things: nothing stays darker than the darkest
 * place that `photo` has close by.
 */
export function liftLines([L, a, b], photo, w, h, amount) {
  if (!amount) return [L, a, b]
  const own = photo.map((plane) => soften(plane, w, h, 2))
  const floor = soften(darkest(own[0], w, h, 5), w, h, 2)
  const out = [L.slice(), a.slice(), b.slice()]
  for (let i = 0; i < L.length; i++) {
    const under = floor[i] - L[i]
    if (under <= 0) continue
    out[0][i] += amount * under
    const much = amount * clamp(under / 0.08)
    for (const c of [1, 2]) out[c][i] += much * (own[c][i] - out[c][i])
  }
  return out
}

/**
 * Light around lamps and lit windows: small, warm or white, and far lighter than around. Bits of
 * sky between leaves look the same, so a dusk picture says where its `lamps` are: boxes of
 * [left, top, right, bottom], as shares of the picture.
 */
export function addGlow([L, a, b], w, h, amount, lamps) {
  if (!amount) return [L, a, b]
  const wide = twice(L, w, h, 24)
  const lamp = L.map((v, i) => {
    if (v - wide[i] <= 0.28) return 0
    if (!lamps) return wide[i] < 0.42 ? v - wide[i] : 0
    const [x, y] = [(i % w) / w, Math.floor(i / w) / h]
    const inside = lamps.some((box) => x >= box[0] && y >= box[1] && x <= box[2] && y <= box[3])
    return inside ? v - wide[i] : 0
  })
  const out = [L.slice(), a.slice(), b.slice()]
  for (const [radius, share] of [
    [3, 0.35],
    [9, 1.4],
    [20, 1.8],
  ]) {
    const light = twice(lamp, w, h, radius)
    const tint = [a, b].map((plane) =>
      twice(
        plane.map((v, i) => v * lamp[i]),
        w,
        h,
        radius,
      ),
    )
    for (let i = 0; i < L.length; i++) {
      if (light[i] < 0.002) continue
      const more = clamp(light[i] * share * amount, 0, 0.16) * (1 - L[i])
      out[0][i] += more
      for (const c of [0, 1])
        out[c + 1][i] += (tint[c][i] / light[i] - out[c + 1][i]) * clamp(more * 3)
    }
  }
  return out
}