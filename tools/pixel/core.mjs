/**
 * Puts the wide drawing into the other painted shapes, so that all of them show the same drawing
 * and not one each. Only what was added around it comes from the drawing of that shape.
 */
import { resizeImage } from '../lib/raster.mjs'
import { planLayout } from '../outpaint/plan.mjs'

/** Where the wide picture is in a painted shape, in pixels of that shape. */
export function placeOf(own, wide, size) {
  const from = planLayout(own, wide).box
  const to = planLayout(own, size).box
  const scale = to.width / from.width
  return {
    scale,
    x: Math.round(to.x - from.x * scale),
    y: Math.round(to.y - from.y * scale),
    width: Math.round(wide.width * scale),
    height: Math.round(wide.height * scale),
    // What was added to the wide picture is only the same in a shape that grew from it.
    scene: {
      left: to.x,
      top: to.y,
      right: to.x + to.width,
      bottom: to.y + to.height,
    },
  }
}

/** How far two pictures of one size are apart, 0 to 255, where `weigh` is not 0. */
function apart(a, b, weigh) {
  let [sum, all] = [0, 0]
  for (let i = 0; i < weigh.length; i += 7) {
    if (!weigh[i]) continue
    for (let c = 0; c < 3; c++) sum += Math.abs(a.data[i * 3 + c] - b.data[i * 3 + c])
    all += 3
  }
  return all ? sum / all : 255
}

/** Both drawings are compared in squares this large, in pixels. */
const CELL = 4

/**
 * The path from one end of a strip to the other that crosses the cheapest squares, as a place
 * across the strip for every step along it. It moves at most one square aside at each step.
 */
export function cheapestPath(cost, along, across) {
  const sum = Float64Array.from(cost)
  for (let n = 1; n < along; n++)
    for (let m = 0; m < across; m++) {
      const before = (n - 1) * across
      const best = Math.min(
        sum[before + m],
        m ? sum[before + m - 1] : Infinity,
        m < across - 1 ? sum[before + m + 1] : Infinity,
      )
      sum[n * across + m] += best
    }
  const path = Array.from({ length: along })
  for (let n = along - 1; n >= 0; n--) {
    const [from, to] =
      n === along - 1
        ? [0, across - 1]
        : [Math.max(0, path[n + 1] - 1), Math.min(across - 1, path[n + 1] + 1)]
    path[n] = from
    for (let m = from; m <= to; m++)
      if (sum[n * across + m] < sum[n * across + path[n]]) path[n] = m
  }
  return path
}

/**
 * How much of the drawing inside a box shows at every place, 0 to 1. Its edge is no straight line,
 * which would cut through a ridge or a tree that the two drawings have in slightly different
 * places: it goes where they look alike, at most `reach` pixels inside the box.
 */
export function cutAlike(inside, around, box, { reach = 360, fade = 16 } = {}) {
  const { width, height } = around
  const share = new Float32Array(width * height)
  for (let y = Math.max(0, box.top); y < Math.min(height, box.bottom); y++)
    share.fill(1, y * width + Math.max(0, box.left), y * width + Math.min(width, box.right))
  const cut = (upright, edge, inward) => {
    const [long, wide] = upright ? [height, width] : [width, height]
    const at = (along, across) => (upright ? along * width + across : across * width + along)
    const [rows, cols] = [Math.ceil(long / CELL), Math.floor(Math.min(reach, wide / 3) / CELL)]
    const cost = new Float64Array(rows * cols)
    for (let along = 0; along < long; along++)
      for (let depth = 0; depth < cols * CELL; depth++) {
        const i = at(along, edge + inward * depth) * 3
        let off = 0
        for (let c = 0; c < 3; c++) off += Math.abs(inside.data[i + c] - around.data[i + c])
        cost[Math.floor(along / CELL) * cols + Math.floor(depth / CELL)] += off / 3 / CELL ** 2
      }
    // Large differences count far more than many small ones.
    const path = cheapestPath(
      cost.map((v) => v * v + 4),
      rows,
      cols,
    )
    for (let along = 0; along < long; along++) {
      const line = path[Math.floor(along / CELL)] * CELL
      for (let depth = 0; depth < line + fade; depth++) {
        const i = at(along, edge + inward * depth)
        share[i] = Math.min(share[i], Math.max(0, (depth - line) / fade))
      }
    }
  }
  if (box.left > 0) cut(true, box.left, 1)
  if (box.right < width) cut(true, box.right - 1, -1)
  if (box.top > 0) cut(false, box.top, 1)
  if (box.bottom < height) cut(false, box.bottom - 1, -1)
  return share
}

/**
 * @param photo  the real picture in this shape
 * @param core   { photo, drawn }: the wide picture, real and drawn
 * @param place  from `placeOf`
 * @param whole  whether all of the wide picture is in this shape, or only the scene
 * @returns null when the shape does not hold the same photo, else `put(onto, fade)`, which gives
 *   `onto` with the drawing in it, fading over `fade` pixels to what is around it. Without
 *   `fade` both are drawings, and they meet where they look alike
 */
export function carryCore(photo, core, place, whole) {
  const { width, height } = photo
  const { scene } = place
  const box = whole
    ? {
        left: place.x,
        top: place.y,
        right: place.x + place.width,
        bottom: place.y + place.height,
      }
    : scene
  const spread = (image) => {
    const small = resizeImage(image, place.width, place.height)
    const data = Buffer.alloc(width * height * 3)
    for (let y = Math.max(0, place.y); y < Math.min(height, place.y + place.height); y++) {
      const [left, right] = [Math.max(0, place.x), Math.min(width, place.x + place.width)]
      const at = ((y - place.y) * place.width + left - place.x) * 3
      small.data.copy(data, (y * width + left) * 3, at, at + (right - left) * 3)
    }
    return { width, height, data }
  }
  const weights = (fade) => {
    const out = new Float32Array(width * height)
    // At the edge of the shape there is nothing to fade to.
    const near = (v, low, high, end) =>
      Math.min(low <= 0 ? 1 : (v - low + 1) / fade, high >= end ? 1 : (high - v) / fade, 1)
    for (let y = Math.max(0, box.top); y < Math.min(height, box.bottom); y++)
      for (let x = Math.max(0, box.left); x < Math.min(width, box.right); x++) {
        const t = Math.min(
          near(x, box.left, box.right, width),
          near(y, box.top, box.bottom, height),
        )
        out[y * width + x] = t * t * (3 - 2 * t)
      }
    return out
  }
  if (apart(spread(core.photo), photo, weights(1)) > 9) return null
  const drawn = spread(core.drawn)
  return (onto, fade) => {
    const share = fade ? weights(fade) : cutAlike(drawn, onto, box)
    const data = Buffer.from(onto.data)
    for (let i = 0; i < share.length; i++)
      if (share[i])
        for (let c = i * 3; c < i * 3 + 3; c++)
          data[c] = Math.round(data[c] + share[i] * (drawn.data[c] - data[c]))
    return { width, height, data }
  }
}