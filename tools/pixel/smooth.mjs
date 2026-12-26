/** Mean of the cells that count around every cell, in three soft passes. */
export function smoothOver(rgb, use, w, h, radius) {
  let [sum, much] = [Float32Array.from(rgb), Float32Array.from(use)]
  for (let i = 0; i < w * h; i++) if (!use[i]) sum.fill(0, i * 3, i * 3 + 3)
  const slide = (src, parts, step, line, n, m) => {
    const out = new Float32Array(src.length)
    for (let j = 0; j < m; j++)
      for (let c = 0; c < parts; c++) {
        const at = (i) => (i * step + j * line) * parts + c
        let total = 0
        for (let i = 0; i <= Math.min(radius, n - 1); i++) total += src[at(i)]
        for (let i = 0; i < n; i++) {
          out[at(i)] = total
          if (i + radius + 1 < n) total += src[at(i + radius + 1)]
          if (i - radius >= 0) total -= src[at(i - radius)]
        }
      }
    return out
  }
  for (let round = 0; round < 3; round++) {
    sum = slide(slide(sum, 3, 1, w, w, h), 3, w, 1, h, w)
    much = slide(slide(much, 1, 1, w, w, h), 1, w, 1, h, w)
  }
  return sum.map((v, i) => v / Math.max(1e-6, much[Math.floor(i / 3)]))
}

/** The soft part of a difference between two pictures: shadows, but no glitter. */
export function softChange(picture, usual, w, h, radius = 6) {
  const change = Float32Array.from(picture, (v, i) => v - usual[i])
  return smoothOver(change, new Uint8Array(w * h).fill(1), w, h, radius)
}