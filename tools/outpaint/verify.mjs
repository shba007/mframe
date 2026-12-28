/** Checks a finished picture before it may replace anything. */
import { FEATHER } from './composite.mjs'

const LIMITS = {
  likeness: 0.8,
  move: 48,
  zoom: 0.05,
  // Steps of brightness, and a share of the detail for `soft`, over the worst stretch of the seam; see `findSeam`.
  ghost: 3,
  cut: 10,
  soft: 0.46,
  bars: 0.35,
  copy: 0.25,
  lostColour: 0.55,
}

function saturation(data, width, area) {
  let sum = 0
  let n = 0
  for (let y = area.y; y < area.y + area.height; y += 4)
    for (let x = area.x; x < area.x + area.width; x += 4) {
      const i = (y * width + x) * 3
      sum +=
        Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2])
      n++
    }
  return sum / Math.max(1, n)
}

/** Did the model return a usable picture? Checked before its colours are fitted. */
export function checkPainted(painted, original, plan, bar) {
  const { canvas, box, margin } = plan
  if (painted.width !== canvas.width || painted.height !== canvas.height)
    return [
      `wrong size: ${painted.width}×${painted.height} instead of ${canvas.width}×${canvas.height}`,
    ]
  const problems = []
  const area = { ...box, x: box.x + margin.x, y: box.y + margin.y }
  const own = saturation(original.data, box.width, { ...box, x: 0, y: 0 })
  const copy = saturation(painted.data, painted.width, area)
  if (own > 12 && copy < own * LIMITS.lostColour) problems.push('the model lost the colours')

  // Rows or columns of the added part that are still one flat bar.
  const wide = plan.axis === 'x'
  const lines = wide ? canvas.width : canvas.height
  const length = wide ? canvas.height : canvas.width
  const from = wide ? area.x : area.y
  const to = from + (wide ? area.width : area.height)
  let added = 0
  let left = 0
  for (let line = 0; line < lines; line += 2) {
    if (line >= from && line < to) continue
    let same = 0
    let n = 0
    for (let k = 0; k < length; k += 8) {
      const i = (wide ? k * canvas.width + line : line * canvas.width + k) * 3
      const d = painted.data
      if ([0, 1, 2].every((c) => Math.abs(d[i + c] - bar.value) <= 6)) same++
      n++
    }
    added++
    if (same / n > 0.97) left++
  }
  if (added && left / added > LIMITS.bars) problems.push(`the ${bar.name} bars were not filled`)
  return problems
}

/** Is the whole original there, unchanged, and does the added part join it? */
export function checkResult(result, original, plan, report) {
  const { box, target } = plan
  if (result.width !== target.width || result.height !== target.height)
    return [`wrong size: ${result.width}×${result.height}`]
  const problems = []
  const inset = {
    left: box.x > 0 ? FEATHER : 0,
    right: target.width - box.x - box.width > 0 ? FEATHER : 0,
    top: box.y > 0 ? FEATHER : 0,
    bottom: target.height - box.y - box.height > 0 ? FEATHER : 0,
  }
  const start = inset.left * 3
  const end = (box.width - inset.right) * 3
  for (let y = inset.top; y < box.height - inset.bottom; y++) {
    const at = ((y + box.y) * target.width + box.x) * 3
    const row = y * box.width * 3
    if (result.data.compare(original.data, row + start, row + end, at + start, at + end) !== 0) {
      problems.push('the original is not intact')
      break
    }
  }
  if (!report) return problems
  const { move, seam, copy } = report
  if (move.score < LIMITS.likeness)
    problems.push(`the model changed the original too much (${move.score.toFixed(2)})`)
  if (Math.hypot(move.dx, move.dy) > LIMITS.move || Math.abs(move.scale - 1) > LIMITS.zoom)
    problems.push('the model moved the original too far')
  if (copy > LIMITS.copy) problems.push(`the added part repeats the original (${copy.toFixed(2)})`)
  if (seam.ghost > LIMITS.ghost)
    problems.push(`the seam shows, shapes do not meet (${seam.ghost.toFixed(1)})`)
  if (seam.cut > LIMITS.cut)
    problems.push(`the seam shows, a line runs along it (${seam.cut.toFixed(1)})`)
  if (seam.soft > LIMITS.soft)
    problems.push(`the seam shows, the added part is blurry (${seam.soft.toFixed(2)})`)
  return problems
}