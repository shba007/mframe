/**
 * Takes out what a recorded page drew over the art, such as a button or rounded corners. The
 * art next to it takes its place, in every picture anew, so that it moves with the rest.
 */
import { grow } from './layers.mjs'

const CORNERS = {
  'top left': [0, 0],
  'top right': [1, 0],
  'bottom left': [0, 1],
  'bottom right': [1, 1],
}

/** Which cells a patch covers. */
export function patchMask({ box, circle, corner, radius = 14 }, w, h) {
  const mask = new Uint8Array(w * h)
  const set = (test) => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (test(x, y)) mask[y * w + x] = 1
  }
  if (box) set((x, y) => x >= box[0] && y >= box[1] && x < box[2] && y < box[3])
  else if (circle) set((x, y) => Math.hypot(x - circle[0], y - circle[1]) <= circle[2])
  else if (CORNERS[corner]) {
    const [right, low] = CORNERS[corner]
    set((x, y) => {
      const [dx, dy] = [radius - (right ? w - 1 - x : x), radius - (low ? h - 1 - y : y)]
      return dx > 0 && dy > 0 && Math.hypot(dx, dy) > radius - 3
    })
  } else throw new Error('a patch needs a "box", a "circle" or a "corner"')
  return mask
}

/** How much lighter the art around a patch is than the art around where it comes from. */
function lightAround(mask, by, { usual, width: w, height: h }) {
  const rim = grow(mask, w, h, 3)
  const [here, there] = [
    [0, 0, 0],
    [0, 0, 0],
  ]
  rim.forEach((on, i) => {
    const [x, y] = [(i % w) + by[0], Math.floor(i / w) + by[1]]
    if (!on || mask[i] || x < 0 || y < 0 || x >= w || y >= h) return
    for (let c = 0; c < 3; c++) {
      here[c] += usual[i * 3 + c]
      there[c] += usual[(y * w + x) * 3 + c]
    }
  })
  return here.map((v, c) => v / Math.max(1, there[c]))
}

/**
 * @param patches each with a shape, `by`: how far away [x, y] the art comes from, and
 *   `match`: true makes it as light as what is around the patch. Or only `light`: how much
 *   lighter the art itself gets
 */
export function mend(clip, patches = []) {
  const { width: w, height: h } = clip
  const moves = new Map()
  for (const patch of patches) {
    const mask = patchMask(patch, w, h)
    // Art that was only shaded, such as along an edge, is still there: it gets its light back.
    const [dx, dy] = patch.light ? [0, 0] : patch.by
    const gain = patch.match ? lightAround(mask, patch.by, clip) : Array(3).fill(patch.light ?? 1)
    mask.forEach((on, i) => {
      if (!on) return
      const [x, y] = [(i % w) + dx, Math.floor(i / w) + dy]
      const from = y * w + x
      if (x < 0 || y < 0 || x >= w || y >= h || (mask[from] && !patch.light))
        throw new Error(`a patch takes its art from outside the picture or from itself`)
      moves.set(i, [from, gain])
    })
  }
  const fix = (picture) => {
    const out = Buffer.from(picture)
    for (const [to, [from, gain]] of moves)
      for (let c = 0; c < 3; c++)
        out[to * 3 + c] = Math.min(255, Math.round(picture[from * 3 + c] * gain[c]))
    return out
  }
  return { ...clip, usual: fix(clip.usual), frames: clip.frames.map(fix) }
}