import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { ROOT } from '../../lib/registry.mjs'
import { drawCarried, findCrossings } from '../carry.mjs'
import { checkUntouched, planCanvas } from '../extend.mjs'
import { growTree, measureSway } from '../foliage.mjs'
import { random } from '../random.mjs'

const [W, H, COUNT] = [80, 40, 40]

/** Leaves that blow left at 4 pixels a picture; the wind repeats after 160 pixels. */
function windyClip() {
  const usual = Buffer.alloc(W * H * 3, 90)
  const frames = Array.from({ length: COUNT }, (_, k) => {
    const frame = Buffer.from(usual)
    for (const [start, y] of [
      [150, 8],
      [90, 20],
      [40, 31],
    ]) {
      const x = (((start - 4 * k) % 160) + 160) % 160
      for (let j = 0; j < 3; j++)
        for (let i = 0; i < 5; i++)
          if (x + i < W) frame.fill(220, ((y + j) * W + x + i) * 3, ((y + j) * W + x + i) * 3 + 3)
    }
    return frame
  })
  return { width: W, height: H, frames, usual }
}

describe('carrying a clip on past its edges', () => {
  const clip = windyClip()
  const zone = new Uint8Array(W * H).fill(1)
  const flow = findCrossings(clip, zone, { reach: 14, edges: ['left', 'right'] })
  const room = [-60, 0, W + 60, H]
  const outside = (k) => {
    const list = []
    drawCarried(flow, k, room, (x, y) => list.push(`${x},${y}`))
    return list.toSorted((a, b) => a.localeCompare(b))
  }

  it('follows leaves over both edges, never into the clip, and closes the loop', () => {
    expect(new Set(flow.crossings.map((c) => c.edge))).toEqual(new Set(['left', 'right']))
    let drawn = 0
    for (let k = 0; k < COUNT; k++)
      for (const cell of outside(k)) {
        const x = Number(cell.split(',')[0])
        expect(x < 0 || x >= W).toBe(true)
        drawn++
      }
    expect(drawn).toBeGreaterThan(100)
    expect(outside(COUNT)).toEqual(outside(0))
  })

  it('has a leaf right outside the edge just before it comes in', () => {
    const { k, y } = flow.crossings.find((c) => c.edge === 'right')
    const before = outside(k - 4).filter((c) => Math.abs(c.split(',')[1] - y) <= 2)
    expect(before.some((c) => Number(c.split(',')[0]) < W + 14)).toBe(true)
  })

  it('grows a tree only outside the clip, from leaves of the clip', () => {
    const next = random(2)
    const leaves = Array.from({ length: W * H }, () => {
      const v = Math.floor(next() * 60)
      return [40 + v, 80 + v, 20]
    })
    const still = Buffer.from(leaves.flat())
    const tree = { width: W, height: H, usual: still, frames: Array(8).fill(still) }
    const guide = { width: 120, height: H, data: Buffer.alloc(120 * H * 3, 60) }
    const mask = Uint8Array.from({ length: 120 * H }, (_, i) => (i % 120 >= W ? 1 : 0))
    const { from } = growTree({ clip: tree, guide, at: [0, 0], mask, source: [0, 0, W, H] })
    expect(from.filter((at, i) => mask[i] && at < 0)).toHaveLength(0)
    expect(measureSway(tree, [0, 5, W, H - 5]).every(([x, y]) => x === 0 && y === 0)).toBe(true)
  })

  it('notices a single changed pixel of the original', () => {
    const shape = { grid: [W + 10, H], at: [5, 0] }
    const draw = (spoil) => (k) => {
      const out = Buffer.alloc((W + 10) * H * 3)
      for (let y = 0; y < H; y++)
        clip.frames[k].copy(out, (y * (W + 10) + 5) * 3, y * W * 3, (y + 1) * W * 3)
      if (spoil && k === 7) out[(20 * (W + 10) + 30) * 3]++
      return out
    }
    expect(() => checkUntouched(clip, shape, draw(false))).not.toThrow()
    expect(() => checkUntouched(clip, shape, draw(true))).toThrow('changes the original')
  })

  it('plans a canvas the model accepts', () => {
    const plan = planCanvas({ grid: [1138, 640], at: [389, 0] }, { width: 360, height: 640 }, 1920)
    expect([plan.width % 16, plan.height % 16]).toEqual([0, 0])
    expect(plan.box.x + plan.box.width).toBeLessThan(plan.width)
  })

  it('keeps personal pieces out of everything that is committed', () => {
    const folder = path.join(ROOT, 'public', 'store')
    for (const file of fs.readdirSync(folder).filter((f) => f.endsWith('.json')))
      expect(fs.readFileSync(path.join(folder, file), 'utf8')).not.toContain('"personal"')
    const recipes = path.join(ROOT, 'tools', 'pixel', 'recipes')
    for (const file of fs.readdirSync(recipes))
      expect(fs.readFileSync(path.join(recipes, file), 'utf8')).not.toContain('"recording"')
  })
})