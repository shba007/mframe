/** Smooth random patterns, for light and mist. */
import { cellNoise } from '../random.mjs'

const ease = (t) => t * t * (3 - 2 * t)

/** Smooth noise from 0 to 1 that repeats after `cols` × `rows` cells. */
export function loopNoise(cols, rows, seed) {
  const dots = Float32Array.from({ length: cols * rows }, (_, i) =>
    cellNoise(i % cols, Math.floor(i / cols), seed),
  )
  return (u, v) => {
    const [x, y] = [Math.floor(u), Math.floor(v)]
    const [a, b] = [ease(u - x), ease(v - y)]
    const at = (i, j) => dots[(((j % rows) + rows) % rows) * cols + (((i % cols) + cols) % cols)]
    const top = at(x, y) * (1 - a) + at(x + 1, y) * a
    return top * (1 - b) + (at(x, y + 1) * (1 - a) + at(x + 1, y + 1) * a) * b
  }
}