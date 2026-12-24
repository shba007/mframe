/** Fallen leaves on the ground: some lie still, others skitter along with each gust. */
import { TAU } from '../motion.mjs'
import { parseHex } from '../palette.mjs'
import { random } from '../random.mjs'

// Per size, the ways a leaf can lie or turn. "o" is its shaded side.
const SHAPES = [
  [['#'], ['#o'], ['#']],
  [['##', 'o.'], ['.#', '#o'], ['##o'], ['#', 'o']],
  [['.##', '##o', 'o..'], ['##..', '.##o'], ['.#.', '##o', '.o.'], ['###o'], ['#..', '##o', '.oo']],
  [
    ['..##.', '.###o', '##oo.', 'o....'],
    ['.#.#.', '####o', '.#oo.', '..o..'],
    ['##...', '.###.', '..##o', '...o.'],
    ['#####', '..ooo'],
    ['.##', '##o', '##o', '.o.'],
  ],
]
const SAMPLES = 96

/**
 * @param settings
 *   layer    the ground; its top is far away and its bottom is near
 *   still    leaves that stay where they are
 *   moving   rows of leaves that move
 *   travel   [far, near] art pixels a leaf goes per loop
 *   colors   ["#rrggbb"]
 *   largest  0 to 3, the size of the nearest leaves (default 3)
 */
export function litter(scene, settings) {
  const { width: w, height: h, palette, wind, seed } = scene
  const { still = 120, moving = 24, travel = [16, 110], largest = 3 } = settings
  const mask = scene.layer(settings.layer)
  const colors = settings.colors.map((hex) => palette.nearest(...parseHex(hex)))
  const shaded = palette.shade(-0.1)
  const ground = palette.shade(-0.06)
  const next = random(seed)
  const area = []
  mask.forEach((on, i) => on && area.push(i))
  const top = Math.floor((area[0] ?? 0) / w)
  const bottom = Math.floor((area.at(-1) ?? 0) / w)
  const depth = (y) => (y - top) / Math.max(1, bottom - top)
  const sizeAt = (y) =>
    Math.min(largest, Math.floor(depth(y) ** 0.7 * (largest + 0.8) + next() * 0.7))

  const paint = (frame, x, y, shape, color, shadow) => {
    const put = (px, py, c) => {
      if (px < 0 || py < 0 || px >= w || py >= h || !mask[py * w + px]) return
      frame[py * w + px] = c === undefined ? ground[frame[py * w + px]] : c
    }
    if (shadow) for (let i = 0; i < shape.at(-1).length; i++) put(x + i + 1, y + shape.length)
    shape.forEach((line, j) => {
      for (let i = 0; i < line.length; i++)
        if (line[i] !== '.') put(x + i, y + j, line[i] === '#' ? color : shaded[color])
    })
  }

  const lying = Array.from({ length: area.length ? still : 0 }, () => {
    const at = area[Math.floor(next() * area.length)]
    const y = Math.floor(at / w)
    const shapes = SHAPES[sizeAt(y)]
    return {
      x: at % w,
      y,
      shape: shapes[Math.floor(next() * shapes.length)],
      color: colors[Math.floor(next() * colors.length)],
    }
  })

  // In a row, every leaf ends the loop where the next one began and looks like it, so the
  // loop closes although each leaf only ever moves forwards.
  const rows = Array.from({ length: area.length ? moving : 0 }, (_, n) => {
    const y = top + Math.round(((n + next()) / moving) ** 0.8 * (bottom - top))
    const go = travel[0] + (travel[1] - travel[0]) * depth(y)
    const shapes = SHAPES[sizeAt(y)]
    const places = []
    for (let x = -go * (1.5 + next()); x < w + go; x += go * (0.65 + next() * 0.7)) places.push(x)
    return {
      y,
      shapes,
      color: colors[Math.floor(next() * colors.length)],
      turns: shapes.length * (1 + Math.floor(next() * 2)),
      first: Math.floor(next() * shapes.length),
      hop: 1 + depth(y) * 3,
      leaves: places.slice(0, -1).map((from, i) => {
        // The way it has come by each moment: far in a gust, hardly at all in a lull.
        const way = [0]
        for (let s = 0; s < SAMPLES; s++)
          way.push(way[s] + Math.max(0.02, wind(from, y, s / SAMPLES)) ** 1.5)
        return { from, to: places[i + 1], way: way.map((v) => v / way[SAMPLES]) }
      }),
    }
  })

  return (frame, t) => {
    for (const { x, y, shape, color } of lying) paint(frame, x, y, shape, color, shape.length > 2)
    const at = (t % 1) * SAMPLES
    const s = Math.floor(at)
    for (const row of rows)
      for (const { from, to, way } of row.leaves) {
        const gone = way[s] + (way[s + 1] - way[s]) * (at - s)
        const turn = Math.floor(gone * row.turns + 1e-6)
        const shape = row.shapes[(row.first + turn) % row.shapes.length]
        const hop = Math.round(row.hop * Math.abs(Math.sin((TAU / 2) * gone * row.turns)))
        paint(frame, Math.round(from + (to - from) * gone), row.y - hop, shape, row.color, hop < 2)
      }
  }
}