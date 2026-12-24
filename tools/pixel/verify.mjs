/** Checks a finished loop. Every check is about something that would be seen on a screen. */

/** How often each pixel changes over the loop, from 0 to 1. */
export function motionMap(frame, count, size) {
  const map = new Float32Array(size)
  let last = frame(count - 1)
  for (let i = 0; i < count; i++) {
    const now = frame(i)
    for (let p = 0; p < size; p++) if (now[p] !== last[p]) map[p] += 1 / count
    last = now
  }
  return map
}

const same = (a, b) => a.every((v, i) => v === b[i])

/**
 * @param piece   see `animate.mjs`
 * @param frame   the finished frames
 * @param quiet   the same frames without what flies over the scene
 * @returns { problems, report }
 */
export function checkLoop(piece, frame, quiet, count) {
  const { pixels, palette, layers, effects } = piece
  const size = pixels.length
  const problems = []
  if (!same(frame(0), frame(count))) problems.push('the loop does not close')
  for (let i = 0; i < count; i += 7)
    if (frame(i).some((c) => c >= palette.size)) problems.push(`colours outside the palette`)

  const map = motionMap(quiet, count, size)
  const moving = new Set(effects.map((e) => e.layer).filter(Boolean))
  const report = { colors: palette.size, moving: {} }
  for (const [name, mask] of Object.entries(layers)) {
    let area = 0
    let moved = 0
    mask.forEach((on, i) => {
      area += on
      if (on && map[i] > 0) moved++
    })
    if (!area) {
      problems.push(`the layer "${name}" is empty`)
      continue
    }
    if (!moving.has(name)) continue
    report.moving[name] = Math.round((100 * moved) / area)
    if (moved < area * 0.05) problems.push(`"${name}" hardly moves`)
  }
  // Moving parts may cross their own outline by a few pixels, and nothing else may change.
  const { width: w } = piece
  let stray = 0
  const near = (i) => {
    for (let j = -6; j <= 6; j++)
      for (let k = -6; k <= 6; k++)
        for (const name of moving) if (layers[name][i + j * w + k]) return true
    return false
  }
  for (let i = 0; i < size; i++) if (map[i] > 0 && !near(i)) stray++
  if (stray) problems.push(`${stray} pixels move outside the moving parts`)
  let still = 0
  for (const v of map) if (v === 0) still++
  report.still = Math.round((100 * still) / size)
  return { problems, report }
}

/** Whether the saved video still shows the same pixels after compression. */
export function checkVideo(decoded, frame, palette) {
  let off = 0
  let worst = 0
  let count = 0
  decoded.forEach((data, n) => {
    if (n % 5) return
    const wanted = frame(n)
    for (let i = 0; i < wanted.length; i++) {
      const color = palette.rgb[wanted[i]]
      const d = Math.max(...color.map((v, c) => Math.abs(v - data[i * 3 + c])))
      if (d > 24) off++
      worst = Math.max(worst, d)
      count++
    }
  })
  const share = (100 * off) / count
  const problems = share > 1 ? [`${share.toFixed(1)}% of the pixels lost their colour`] : []
  return { problems, report: { blurred: `${share.toFixed(2)}%`, worst } }
}

/** Whether a saved video of RGB pictures still shows them, and all of them. */
export function checkClose(decoded, frames) {
  let off = 0
  let count = 0
  decoded.forEach((data, n) => {
    if (n % 5) return
    for (let i = 0; i < data.length; i++, count++) if (Math.abs(data[i] - frames[n][i]) > 24) off++
  })
  const share = (100 * off) / count
  const problems = share > 1 ? [`${share.toFixed(1)}% of the pixels lost their colour`] : []
  return { problems, blurred: `${share.toFixed(2)}%` }
}