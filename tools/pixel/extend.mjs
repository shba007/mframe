/**
 * Puts a restored clip, whole and unchanged, into a larger picture. Only what is around it
 * is new: a painting for everything that stands still, the clip's own leaves for a tree that
 * was cut off, and the paths of its leaves carried on past the edges.
 */
import { compose } from '../outpaint/composite.mjs'
import { resizeImage } from '../lib/raster.mjs'
import { brightSpots, echo, leaningTree, nightSky, outlineMask } from './beyond.mjs'
import { drawCarried, findCrossings } from './carry.mjs'
import { EFFECTS } from './effects/index.mjs'
import { sway } from './effects/sway.mjs'
import { enlarge, toRgbBytes } from './encode.mjs'
import { growTree, isLeaf, measureSway } from './foliage.mjs'
import { fillBehind, grow, polygonMask } from './layers.mjs'
import { makeWind } from './motion.mjs'
import { Palette, buildPalette } from './palette.mjs'
import { flatten, removeSpecks, toGrid } from './pixelize.mjs'
import { random, seedFor } from './random.mjs'
import { blendSky, growSky } from './sky.mjs'

/** The model works in blocks of 16, so the canvas can be a little larger than the picture. */
export function planCanvas({ grid, at }, clip, longest) {
  const zoom = longest / Math.max(...grid)
  const [width, height] = grid.map((v) => Math.ceil((v * zoom) / 16) * 16)
  const x = Math.round(at[0] * zoom + (width - grid[0] * zoom) / 2)
  const y = Math.round(at[1] * zoom + (height - grid[1] * zoom) / 2)
  const [w, h] = [clip.width, clip.height].map((v) => Math.round(v * zoom))
  return { zoom, width, height, box: { x, y, width: w, height: h } }
}

/** The clip on white: the model replaces the white. */
export function drawCanvas(clip, plan) {
  const { box } = plan
  const own = resizeImage(
    { width: clip.width, height: clip.height, data: Buffer.from(clip.usual) },
    box.width,
    box.height,
  )
  const data = Buffer.alloc(plan.width * plan.height * 3, 255)
  for (let y = 0; y < box.height; y++) {
    const to = ((y + box.y) * plan.width + box.x) * 3
    own.data.copy(data, to, y * box.width * 3, (y + 1) * box.width * 3)
  }
  return { width: plan.width, height: plan.height, data }
}

/** Colours that really are in a picture, not averages, so flat areas meet without a line. */
function realColors(data, colors) {
  const near = buildPalette([{ data }], colors, 1)
  const seen = near.rgb.map(() => new Map())
  for (let i = 0; i < data.length; i += 3) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]]
    const list = seen[near.nearest(r, g, b)]
    const key = (r << 16) | (g << 8) | b
    list.set(key, (list.get(key) ?? 0) + 1)
  }
  return seen
    .filter((list) => list.size)
    .map((list) => [...list].reduce((a, b) => (b[1] > a[1] ? b : a))[0])
    .map((key) => [key >> 16, (key >> 8) & 255, key & 255])
}

/** The painting on the art grid, lined up with the clip and in the clip's own colours. */
function placePainting(painted, clip, shape, plan, colors) {
  const { grid, at } = shape
  const [W, H] = grid
  const fine = 2
  const size = [painted.width, painted.height].map((v) => Math.round((v * fine) / plan.zoom))
  const big = resizeImage(painted, ...size)
  const target = { width: W * fine, height: H * fine }
  const box = {
    x: at[0] * fine,
    y: at[1] * fine,
    width: clip.width * fine,
    height: clip.height * fine,
  }
  const margin = {
    x: Math.max(0, Math.round((plan.box.x / plan.zoom - at[0]) * fine)),
    y: Math.max(0, Math.round((plan.box.y / plan.zoom - at[1]) * fine)),
  }
  const own = enlarge({ width: clip.width, height: clip.height, data: clip.usual }, fine)
  const { image, report } = compose(own, big, { target, box, margin, axis: at[0] ? 'x' : 'y' })
  if (report.move.score < 0.8)
    throw new Error('the painting does not match the clip; try another seed')
  const palette = new Palette(realColors(clip.usual, colors))
  return { art: removeSpecks(toGrid(image, fine, palette), palette), palette, report }
}

const boxMask = (w, h, boxes) => {
  const mask = new Uint8Array(w * h)
  for (const [left, top, right, bottom] of boxes)
    for (let y = Math.max(0, top); y < Math.min(h, bottom); y++)
      mask.fill(1, y * w + left, y * w + right)
  return mask
}

/** The part of a cut-off tree that is outside the clip. */
function makeTree(clip, shape, art, palette, tree) {
  const [W, H] = shape.grid
  const { width: w } = clip
  const { pixels } = art
  const rough = polygonMask(
    shape.tree.map(([x, y]) => [x / W, y / H]),
    W,
    H,
  )
  const edge = shape.at[0] + w
  const mask = rough.map((on, i) =>
    on && i % W >= edge && isLeaf(...palette.rgb[pixels[i]]) ? 1 : 0,
  )
  const guide = { width: W, height: H, data: toRgbBytes(pixels, palette) }
  const wide = grow(mask, W, H, 8).map((on, i) => (on && i % W >= edge ? 1 : 0))
  const { from, light } = growTree({ ...tree, clip, guide, at: shape.at, mask: wide })
  const lean = measureSway(clip, tree.sway)
  const [top, still] = tree.moves
  /** How much the outline moves: like the clip at the edge, and all along further out. */
  const share = (x, y) => {
    const own = Math.max(0, Math.min(1, (still - (y - shape.at[1])) / (still - top)))
    return Math.max(own, 0.45 * Math.min(1, (x - edge) / 70))
  }
  const cells = []
  wide.forEach((on, i) => {
    if (on && from[i] >= 0) cells.push(i)
  })
  const shares = cells.map((i) => share(i % W, Math.floor(i / W)))
  const bare = grow(mask, W, H, 5).map((on, i) => (on && i % W >= edge ? 1 : 0))
  return {
    lean,
    bare,
    behind: fillBehind({ width: W, height: H, pixels }, bare),
    draw(out, k) {
      const [dx, dy] = lean[k]
      const frame = clip.frames[k]
      cells.forEach((i, n) => {
        // The outline sways as a whole; the leaves inside it have their own movement.
        const x = Math.max(edge, (i % W) - Math.round(dx * shares[n]))
        const y = Math.max(0, Math.floor(i / W) - Math.round(dy * shares[n]))
        if (!mask[Math.min(H - 1, y) * W + Math.min(W - 1, x)]) return
        const q = from[i] * 3
        if (!isLeaf(frame[q], frame[q + 1], frame[q + 2])) return
        for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.min(255, frame[q + c] * (light[i] || 1))
      })
    },
  }
}

const strength = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b)

/**
 * Swaps the painted leaves on added ground for still leaves of the clip, laid out as thickly
 * as there. `rows` are the rows of the ground in the clip.
 */
function layLeaves(pixels, clip, shape, palette, rows, seed) {
  const [W, H] = shape.grid
  const [ax, ay] = shape.at
  const { width: w, usual } = clip
  const added = (x) => x < ax || x >= ax + w
  // Asphalt is bluish; anything warmer or greener is a leaf or its smudge.
  const vivid = palette.rgb.map(([r, g, b]) => Math.max(r, g) > b + 3)
  const ground = new Uint8Array(W * H)
  for (let y = rows[0] + ay; y < rows[1] + ay; y++)
    for (let x = 0; x < W; x++) if (added(x) && vivid[pixels[y * W + x]]) ground[y * W + x] = 1
  const near = grow(ground, W, H, 1).map((on, i) => (on && added(i % W) ? 1 : 0))
  // Filled along the rows, so that kerbs and cracks stay straight.
  const out = pixels.slice()
  near.forEach((on, i) => {
    if (!on) return
    const row = i - (i % W)
    for (let d = 1; d < W; d++) {
      const from = [i - d, i + d].find((p) => p >= row && p < row + W && added(p - row) && !near[p])
      if (from === undefined) continue
      out[i] = pixels[from]
      return
    }
  })
  // Still leaves of the clip.
  const seen = new Uint8Array(usual.length / 3)
  const leaves = []
  for (let start = rows[0] * w; start < rows[1] * w; start++) {
    const cells = []
    const visit = (p) => {
      if (p < rows[0] * w || p >= rows[1] * w || seen[p]) return
      if (strength(...usual.subarray(p * 3, p * 3 + 3)) < 40) return
      seen[p] = 1
      cells.push(p)
    }
    visit(start)
    for (let k = 0; k < cells.length; k++)
      for (const d of [-w - 1, -w, 1 - w, -1, 1, w - 1, w, w + 1]) visit(cells[k] + d)
    if (cells.length < 5 || cells.length > 150) continue
    const xs = cells.map((p) => p % w)
    const x0 = Math.min(...xs)
    if (x0 < 9 || Math.max(...xs) > w - 3 || Math.max(...xs) - x0 > 40) continue
    leaves.push({ x0, cells })
  }
  const next = random(seed)
  const room = W - w
  for (let n = 0; n < Math.round((leaves.length * room) / w); n++) {
    const leaf = leaves[n % leaves.length]
    const at = Math.floor(next() * room)
    const x = at < ax ? at : at + w
    const shift = Math.round((next() - 0.5) * 6)
    const flip = next() < 0.5
    const wide = Math.max(...leaf.cells.map((p) => p % w)) - leaf.x0
    for (const p of leaf.cells) {
      const dx = (p % w) - leaf.x0
      const X = x + (flip ? wide - dx : dx)
      const y = Math.floor(p / w) + shift
      if (X >= W || !added(X) || y < rows[0] || y >= rows[1]) continue
      out[(y + ay) * W + X] = palette.nearest(...usual.subarray(p * 3, p * 3 + 3))
    }
  }
  return out
}

/**
 * The clip's sky colour at one of its sides, for every row that is sky there. The outermost
 * two columns are left out: the recording softened them.
 */
function besideJoin(clip, x, inward) {
  return Array.from({ length: clip.height }, (_, y) => {
    const near = [2, 3, 4].map((d) => (y * clip.width + x + inward * d) * 3)
    const colors = near.map((p) => clip.usual.subarray(p, p + 3))
    if (colors.some(([r, g, b]) => isLeaf(r, g, b) || r + g + b < 420)) return null
    return [0, 1, 2].map((c) => colors.reduce((sum, rgb) => sum + rgb[c], 0) / 3)
  })
}

/** Leaves high in added sky: they cross it level, so none reaches the clip. */
function skyLeaves(model, rows, count, seed) {
  const shapes = model.crossings.filter((c) => c.shapes[0].size > 3 && c.shapes[0].size < 30)
  if (!shapes.length) return []
  return Array.from({ length: count }, (_, n) => {
    const like = shapes[(n * 7 + seed) % shapes.length]
    const y = rows[0] + ((n + 0.5) * (rows[1] - rows[0])) / count
    const k = (n * 37 + seed) % model.count
    return { ...like, edge: 'right', x: -20, y, k, pace: 0.8 + ((n * 5) % 7) / 14, rise: 0 }
  })
}

/**
 * @returns (k) => RGB bytes of picture k of the loop, and the still painting around the clip
 */
export function extend(clip, recipe, shape, painted, plan) {
  const [W, H] = shape.grid
  const [ax, ay] = shape.at
  const { width: w, height: h, frames } = clip
  const count = frames.length
  const { art, palette, report } = placePainting(painted, clip, shape, plan, recipe.colors ?? 200)
  let { pixels } = art
  let area
  let list
  if (shape.sky) {
    area = polygonMask(
      shape.sky.map(([x, y]) => [x / W, y / H]),
      W,
      H,
    )
    // Added sky only has colours of the clip's own sky.
    const [left, top, right, bottom] = recipe.sky
    const rows = Array.from({ length: bottom - top }, (_, y) =>
      clip.usual.subarray(((y + top) * w + left) * 3, ((y + top) * w + right) * 3),
    )
    const own = new Set(realColors(Buffer.concat(rows), 18).map((c) => palette.nearest(...c)))
    list = [...own]
    const sky = new Palette(list.map((i) => palette.rgb[i]))
    const to = palette.lab.map((lab) => list[sky.nearestLab(lab)])
    // An outline drawn by hand stops short of the roofs; the sky goes on down to them.
    const alike = palette.lab.map(([L, a, b], i) => {
      const [M, c, d] = palette.lab[to[i]]
      return Math.hypot(L - M, a - c, b - d) < 0.03
    })
    const added = area.map((on, i) => (on || i % W < ax || i % W >= ax + w ? 1 : 0))
    area = growSky(
      area,
      pixels.map((c, i) => (added[i] && alike[c] ? 1 : 0)),
      W,
      H,
      45,
    )
    area.forEach((on, i) => {
      if (on && isLeaf(...palette.rgb[pixels[i]])) area[i] = 0
    })
    pixels = pixels.map((c, i) => (area[i] ? to[c] : c))
    pixels = flatten({ ...art, pixels }, area, palette, { smallest: 16, merge: 0.008 }).pixels
  }
  if (shape.ground) pixels = layLeaves(pixels, clip, shape, palette, shape.ground, recipe.seed ?? 1)
  const tree = shape.tree && makeTree(clip, shape, { ...art, pixels }, palette, recipe.tree)
  if (tree) {
    // What was behind the crown is sky too, down to the lawn.
    pixels = tree.behind
    if (area) {
      const sky = area.map((on, i) => ((on || tree.bare[i]) && list.includes(pixels[i]) ? 1 : 0))
      const hole = tree.bare.map((on, i) => (on && sky[i] ? 1 : 0))
      const joins = [
        [ax, ax - 1, -1],
        [ax + w - 1, ax + w, 1],
      ].map(([edge, x, side]) => ({ x, side, colors: besideJoin(clip, edge - ax, -side) }))
      // Bands that differ very little still show as a line, so the clip's tones there count too.
      const tones = joins.flatMap((join) => join.colors.filter(Boolean))
      const colors = [...new Set([...list, ...tones.map((rgb) => palette.nearest(...rgb))])]
      const seed = recipe.seed ?? 1
      pixels = blendSky({ ...art, pixels }, { sky, hole, joins, palette, colors, seed })
      pixels = flatten({ ...art, pixels }, sky, palette, { smallest: 16, merge: 0.002 }).pixels
    }
  }
  // Other trees lean in the same gusts, each a moment earlier the further right it stands.
  const lean = recipe.tree ? measureSway(clip, recipe.tree.sway) : [[0, 0]]
  const most = Math.max(1, ...lean.map(([dx]) => Math.abs(dx)))
  const gusts = makeWind({ gusts: 2 })
  const wind = (x, _, t) => {
    const early = Math.round((x - ax - w) / 30)
    if (!recipe.tree) return gusts(x, _, t)
    return lean[(((Math.floor(t * count + 1e-6) + early) % count) + count) % count][0] / most
  }
  const others = (shape.sways ?? []).map(({ outline, ...settings }, n) => {
    const area = polygonMask(
      outline.map(([x, y]) => [x / W, y / H]),
      W,
      H,
    )
    const mask = area.map((on, i) => (on && isLeaf(...palette.rgb[pixels[i]]) ? 1 : 0))
    const scene = { width: W, height: H, art: pixels, wind, layer: () => mask }
    return sway({ ...scene, seed: seedFor(recipe.seed ?? 1, `sway${n}`) }, settings)
  })
  // What the model painted twice, such as a second reflection, gives way to what is next to it.
  for (const { box, by } of shape.covers ?? [])
    boxMask(W, H, [box]).forEach((on, i) => on && (pixels[i] = pixels[i + by[1] * W + by[0]]))
  const trees = (shape.trees ?? []).map((one) => leaningTree(clip, shape, { pixels, palette }, one))
  const behind = pixels.slice()
  for (const lean of trees) lean.behind.forEach((c, i) => lean.tree[i] && (behind[i] = c))
  const night = shape.night && nightSky(clip, shape, { pixels: behind, palette }, shape.night)
  const waters = (shape.echoes ?? []).map((one) => echo(clip, shape, { pixels, palette }, one))
  const parts = (shape.effects ?? []).map(({ effect, outline, bright, ...settings }, n) => {
    if (!EFFECTS[effect]) throw new Error(`there is no effect "${effect}"`)
    let mask = outlineMask(outline, W, H)
    if (bright) mask = brightSpots(mask, { width: W, height: H, pixels, palette }, bright)
    const scene = { width: W, height: H, art: pixels, palette, wind, layer: () => mask }
    return EFFECTS[effect]({ ...scene, seed: seedFor(recipe.seed ?? 1, `${effect}${n}`) }, settings)
  })
  const edges = [ax > 0 && 'left', ax + w < W && 'right', ay > 0 && 'top'].filter(Boolean)
  const flows = (recipe.leaves ?? []).map(({ boxes, minus = [], ...settings }) => {
    const out = boxMask(w, h, minus)
    const zone = boxMask(w, h, boxes).map((on, i) => (on && !out[i] ? 1 : 0))
    return findCrossings(clip, zone, { ...settings, edges })
  })
  if (shape.skyLeaves) {
    const { rows, count: many } = shape.skyLeaves
    const air = flows.at(-1)
    air.crossings.push(
      ...skyLeaves(
        air,
        rows.map((y) => y - ay),
        many,
        recipe.seed ?? 1,
      ),
    )
  }
  // Things that stand in front of the leaves, such as a lamp post.
  const front = shape.front && boxMask(W, H, shape.front)
  const room = [-ax, -ay, W - ax, H - ay]
  const draw = (k) => {
    const index = pixels.slice()
    for (const move of others) move(index, k / count)
    for (const part of parts) part(index, k / count)
    for (const lean of trees) lean.draw(index, k)
    const out = toRgbBytes(index, palette)
    // Stars that twinkle and trees that lean go over the new sky as they went over the painted.
    night?.area.forEach((on, i) => {
      if (!on) return
      const [now, then] = [palette.rgb[index[i]], palette.rgb[behind[i]]]
      for (let c = 0; c < 3; c++)
        out[i * 3 + c] = Math.max(0, Math.min(255, night.rgb[i * 3 + c] + now[c] - then[c]))
    })
    for (const water of waters) water(out, k)
    tree?.draw(out, k)
    for (const flow of flows)
      drawCarried(flow, k, room, (x, y, r, g, b) => {
        const [X, Y] = [x + ax, y + ay]
        if (X < 0 || Y < 0 || X >= W || Y >= H || front?.[Y * W + X]) return
        const p = (Y * W + X) * 3
        out[p] = r
        out[p + 1] = g
        out[p + 2] = b
      })
    // The clip goes in last, and nothing is drawn over it.
    for (let y = 0; y < h; y++)
      frames[k].copy(out, ((y + ay) * W + ax) * 3, y * w * 3, (y + 1) * w * 3)
    return out
  }
  return { draw, report: { ...report, crossings: flows.map((f) => f.crossings.length) } }
}

/** Every pixel of the clip must be in every picture, exactly as it was restored. */
export function checkUntouched(clip, { grid, at }, draw) {
  const [W] = grid
  const { width: w, height: h, frames } = clip
  frames.forEach((frame, k) => {
    const out = draw(k)
    for (let y = 0; y < h; y++) {
      const from = ((y + at[1]) * W + at[0]) * 3
      if (out.compare(frame, y * w * 3, (y + 1) * w * 3, from, from + w * 3))
        throw new Error(`picture ${k} changes the original in row ${y}`)
    }
  })
}