/** In-between shapes, cut from a wider or taller version. Only added area may go. */
import { parseAspect } from '../../src/utils/aspects.ts'
import { planLayout } from '../outpaint/plan.mjs'

/**
 * The largest part of `canvas` in the shape `aspect` that holds the whole original, or null.
 * `original` and `canvas` are sizes; the original sits where the outpaint tool puts it.
 */
export function planTrim(original, canvas, aspect) {
  const { box } = planLayout(original, canvas)
  const ratio = parseAspect(aspect)
  const width = Math.min(canvas.width, Math.round(canvas.height * ratio))
  const height = Math.min(canvas.height, Math.round(canvas.width / ratio))
  if (width < box.width || height < box.height) return null
  // Keeps the original in the middle, as far as the canvas allows.
  const place = (at, own, size, whole) =>
    Math.max(0, Math.min(whole - size, Math.round(at + own / 2 - size / 2)))
  const x = place(box.x, box.width, width, canvas.width)
  const y = place(box.y, box.height, height, canvas.height)
  if (x > box.x || y > box.y) return null
  if (x + width < box.x + box.width || y + height < box.y + box.height) return null
  return { x, y, width, height, box: { ...box, x: box.x - x, y: box.y - y } }
}

// Smaller pictures would look worse than another shape does on the same screen.
const MIN_SIDE = 800

/** The best source for a shape among `sources`: the one that leaves the largest picture. */
export function bestTrim(original, sources, aspect) {
  let best = null
  for (const source of sources) {
    const cut = planTrim(original, source, aspect)
    if (!cut || Math.min(cut.width, cut.height) < MIN_SIDE) continue
    if (!best || cut.width * cut.height > best.cut.width * best.cut.height) best = { source, cut }
  }
  return best
}

export function cropImage({ width, data }, cut) {
  const out = Buffer.allocUnsafe(cut.width * cut.height * 3)
  for (let y = 0; y < cut.height; y++) {
    const from = ((y + cut.y) * width + cut.x) * 3
    data.copy(out, y * cut.width * 3, from, from + cut.width * 3)
  }
  return { width: cut.width, height: cut.height, data: out }
}

/** Mean difference between the original and its place in a finished picture. */
export function compareOriginal(picture, original, box, inset = 26) {
  let sum = 0
  let n = 0
  for (let y = inset; y < box.height - inset; y += 2)
    for (let x = inset; x < box.width - inset; x += 2) {
      const a = (y * box.width + x) * 3
      const b = ((y + box.y) * picture.width + x + box.x) * 3
      for (let c = 0; c < 3; c++) sum += Math.abs(original.data[a + c] - picture.data[b + c])
      n += 3
    }
  return sum / n
}