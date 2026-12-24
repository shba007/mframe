/** Small things that travel: falling leaves, leaves sliding over a path, fireflies. */
import { parseHex } from '../palette.mjs'
import { random } from '../random.mjs'
import { TAU } from '../motion.mjs'

const LEAF = [['##', '#.'], ['##'], ['.#', '##'], ['#'], ['#.', '.#'], ['#', '#']]
const SPRITES = {
  leaf: LEAF,
  'small-leaf': [['#'], ['##'], ['#'], ['#', '#']],
  'big-leaf': [
    ['.##', '###', '#..'],
    ['####'],
    ['##.', '###', '..#'],
    ['#', '#', '#'],
    ['.##', '##.'],
  ],
  dot: [['#']],
}

/**
 * @param settings
 *   sprite    leaf, small-leaf, big-leaf or dot
 *   count     how many there are
 *   area      [left, top, right, bottom] where they start, as fractions (may be outside)
 *   from      or: a layer to start from
 *   travel    [x, y] in art pixels from start to end
 *   loops     loops one trip takes; slow things need more (default 1)
 *   wobble    [size, times] sideways swinging on the way
 *   only      a layer they must stay on
 *   colors    ["#rrggbb"], drawn with the closest palette colours
 *   blink     true: fades in and out on the way, as fireflies do
 *   tumble    turns per trip (default 3)
 */
export function particles(scene, settings) {
  const { width: w, height: h, palette, wind, seed } = scene
  const { count = 20, travel, loops = 1, wobble = [3, 2], tumble = 3, blink = false } = settings
  const shapes = SPRITES[settings.sprite ?? 'leaf']
  if (!shapes) throw new Error(`Unknown sprite "${settings.sprite}"`)
  const colors = settings.colors.map((hex) => palette.nearest(...parseHex(hex)))
  const only = settings.only && scene.layer(settings.only)
  const next = random(seed)
  const starts = []
  if (settings.from) scene.layer(settings.from).forEach((on, i) => on && starts.push(i))
  const [left, top, right, bottom] = settings.area ?? [0, 0, 1, 1]
  const all = Array.from({ length: count }, () => {
    const pick = starts[Math.floor(next() * starts.length)]
    return {
      x: starts.length ? pick % w : (left + next() * (right - left)) * w,
      y: starts.length ? Math.floor(pick / w) : (top + next() * (bottom - top)) * h,
      speed: 0.75 + next() * 0.5,
      phase: next(),
      turn: next(),
      color: colors[Math.floor(next() * colors.length)],
    }
  })
  const paint = (frame, x, y, color) => {
    if (x < 0 || y < 0 || x >= w || y >= h || (only && !only[y * w + x])) return
    frame[y * w + x] = color
  }
  return (frame, t) => {
    for (const p of all)
      // A trip of several loops is followed by its copies, one loop apart, so it repeats.
      for (let copy = 0; copy < loops; copy++) {
        const s = ((t + copy) / loops + p.phase) % 1
        // Faster in a gust, without changing when the trip ends.
        const eased = s + (0.05 * wind(p.x, p.y, t) * Math.sin(Math.PI * s)) / loops
        const swing = Math.sin(TAU * (wobble[1] * s + p.turn))
        const x = Math.round(p.x + travel[0] * p.speed * eased + wobble[0] * swing)
        const y = Math.round(p.y + travel[1] * p.speed * eased + wobble[0] * 0.3 * swing)
        if (blink) {
          if (Math.sin(Math.PI * s) * (0.6 + 0.4 * Math.sin(TAU * (3 * s + p.turn))) > 0.45)
            paint(frame, x, y, p.color)
          continue
        }
        const shape = shapes[Math.floor((s * tumble + p.turn) * shapes.length) % shapes.length]
        shape.forEach((row, j) => {
          for (let i = 0; i < row.length; i++)
            if (row[i] === '#') paint(frame, x + i, y + j, p.color)
        })
      }
  }
}