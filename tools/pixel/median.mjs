/** The most common value of every byte over the frames: whatever flies past disappears. */
export function median(frames) {
  const out = new Uint8Array(frames[0].length)
  const seen = new Uint16Array(256)
  for (let i = 0; i < out.length; i++) {
    seen.fill(0)
    for (const f of frames) seen[f[i]]++
    let sum = seen[0]
    let v = 0
    while (sum * 2 < frames.length) sum += seen[++v]
    out[i] = v
  }
  return out
}