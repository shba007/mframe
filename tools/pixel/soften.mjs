/** Mean of a square around every value, in one plane. */
export function soften(plane, w, h, radius) {
  const pass = (from, along, across, step, turn) => {
    const out = new Float32Array(from.length)
    for (let j = 0; j < across; j++) {
      let sum = 0
      let n = 0
      for (let i = 0; i < Math.min(radius, along); i++, n++) sum += from[j * turn + i * step]
      for (let i = 0; i < along; i++) {
        if (i + radius < along) {
          sum += from[j * turn + (i + radius) * step]
          n++
        }
        if (i - radius - 1 >= 0) {
          sum -= from[j * turn + (i - radius - 1) * step]
          n--
        }
        out[j * turn + i * step] = sum / n
      }
    }
    return out
  }
  return pass(pass(plane, w, h, 1, w), h, w, w, 1)
}