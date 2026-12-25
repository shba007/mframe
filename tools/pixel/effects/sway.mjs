/** Leaves and grass that bend in the wind, clump by clump. */
import { fillBehind, grow } from '../layers.mjs'
import { clumps, TAU } from '../motion.mjs'

/**
 * @param settings
 *   layer    the part that moves
 *   amount   the furthest a clump moves, in art pixels
 *   clump    [width, height] of a clump, in art pixels
 *   far      movement at the top of the part, compared with the bottom (default 1)
 *   anchor   [x, y] of the foot, as fractions; nothing moves there
 *   reach    how far from the anchor the full movement starts, as a fraction of the height
 *   behind   false leaves the still behind the part, instead of filling in what it covers
 *   bend     true for blades: the tip moves and the foot stays
 *   flutter  small quick movement of every clump by itself (0 to 1)
 */
export function sway(scene, settings) {
  const { width: w, height: h, art, wind, seed } = scene
  const { amount = 2, clump = [7, 6], far = 1, bend = false, flutter = 0.3, lift = 0.35 } = settings
  const mask = scene.layer(settings.layer)
  const strength = scene.rest && scene.strength?.[settings.layer]
  const behind =
    settings.behind === false ? art : fillBehind({ width: w, height: h, pixels: art }, mask)
  const reach = grow(mask, w, h, Math.ceil(amount) + 1)
  let [top, bottom] = [h, 0]
  mask.forEach((on, i) => {
    if (!on) return
    top = Math.min(top, Math.floor(i / w))
    bottom = Math.max(bottom, Math.floor(i / w))
  })
  const near = (y) => {
    const part = Math.max(0, Math.min(1, (y - top) / Math.max(1, bottom - top)))
    return far + (1 - far) * part
  }
  const { of, list } = clumps(w, h, clump, seed)

  const cells = []
  for (let i = 0; i < reach.length; i++) if (reach[i]) cells.push(i)
  const weight = new Float32Array(cells.length)
  cells.forEach((at, n) => {
    const x = at % w
    const y = (at - x) / w
    let k = near(y)
    if (settings.anchor) {
      const [ax, ay] = [settings.anchor[0] * w, settings.anchor[1] * h]
      const away = Math.hypot(x - ax, y - ay) / ((settings.reach ?? 0.3) * h)
      k *= Math.min(1, Math.max(0, away - 0.25) * 1.33) ** 1.2
    }
    if (bend) k *= Math.max(0, Math.min(1, 0.5 - (y - list[of[at]].y) / clump[1]))
    weight[n] = strength ? k * strength[at] : k
  })

  const pushX = new Float32Array(list.length)
  const pushY = new Float32Array(list.length)
  const push = (t) =>
    list.forEach((c, i) => {
      const quick = Math.sin(TAU * ((5 + Math.floor(c.own * 4)) * t + c.own * 9))
      const gust = wind(c.x, c.y, t)
      // Leaning a little downwind: grass never bends as far against the wind.
      pushX[i] = amount * (0.25 + 0.75 * gust + flutter * quick * (0.5 + 0.5 * gust))
      pushY[i] = amount * lift * (0.6 * wind(c.x + 40, c.y, t) + flutter * quick)
    })
  // A still is where the loop begins, so everything moves from where it is in the still.
  let from0 = null
  if (scene.rest) {
    push(0)
    from0 = [pushX.slice(), pushY.slice()]
  }
  return (frame, t) => {
    push(t)
    if (from0)
      for (let i = 0; i < list.length; i++) {
        pushX[i] -= from0[0][i]
        pushY[i] -= from0[1][i]
      }
    // On a still, leaves take along the light that is already drawn on them.
    const before = scene.rest ? frame.slice() : art
    for (let n = 0; n < cells.length; n++) {
      const at = cells[n]
      const x = at % w
      const y = (at - x) / w
      const c = of[at]
      const fx = Math.max(0, Math.min(w - 1, x - Math.round(pushX[c] * weight[n])))
      const fy = Math.max(0, Math.min(h - 1, y - (bend ? 0 : Math.round(pushY[c] * weight[n]))))
      const from = fy * w + fx
      if (mask[from]) frame[at] = before[from]
      else if (mask[at]) frame[at] = (behind === art ? before : behind)[at]
    }
  }
}