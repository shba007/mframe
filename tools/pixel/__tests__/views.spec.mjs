import { describe, expect, it } from 'vite-plus/test'
import { ASPECTS } from '../../../src/utils/aspects.ts'
import { PAINTED, boxIn, cutArt, placeIn, planViews } from '../views.mjs'

const own = PAINTED['16:9']

describe('a photo that is almost one of the shapes', () => {
  it('gets that shape too, with nothing cut off', () => {
    const own = { width: 3840, height: 6834 }
    const view = planViews(own).find((v) => v.aspect === '9:16')
    const box = boxIn(own, PAINTED[view.from])
    expect(view.cut.y).toBeLessThanOrEqual(box.y)
    expect(view.cut.y + view.cut.height).toBeGreaterThanOrEqual(box.y + box.height)
    expect(Math.abs(view.cut.width / view.cut.height / (9 / 16) - 1)).toBeLessThan(0.01)
  })
})

describe('the shapes of one scene', () => {
  it('has all ten shapes, each with the whole scene in it', () => {
    const views = planViews(own)
    expect(views.map((v) => v.aspect)).toEqual([...ASPECTS])
    for (const { from, cut } of views) {
      const box = boxIn(own, PAINTED[from])
      expect(cut.x).toBeLessThanOrEqual(Math.ceil(box.x))
      expect(cut.y).toBeLessThanOrEqual(Math.ceil(box.y))
      expect(cut.x + cut.width).toBeGreaterThanOrEqual(Math.floor(box.x + box.width))
      expect(cut.y + cut.height).toBeGreaterThanOrEqual(Math.floor(box.y + box.height))
      expect(cut.x + cut.width).toBeLessThanOrEqual(PAINTED[from].width / 2)
      expect(cut.y + cut.height).toBeLessThanOrEqual(PAINTED[from].height / 2)
    }
  })

  it('cuts a part out of the art', () => {
    const pixels = Uint8Array.from({ length: 12 }, (_, i) => i)
    expect([...cutArt(pixels, 4, { x: 1, y: 1, width: 2, height: 2 })]).toEqual([5, 6, 9, 10])
  })

  it('puts layers and effects on the same thing in every shape', () => {
    const recipe = {
      layers: {
        sky: {
          polygon: [
            [0, 0],
            [1, 0],
            [1, 0.5],
            [0, 0.5],
          ],
        },
        tree: { point: [0.5, 0.5] },
      },
      effects: [{ type: 'smoke', at: [0.5, 0.25], rise: 60 }],
    }
    const grid = { width: 540, height: 1200 }
    const box = boxIn(own, PAINTED['9:20'])
    const { layers, effects } = placeIn(recipe, grid, box)
    const y = (v) => (box.y + v * box.height) / grid.height
    expect(layers.tree.point[1]).toBeCloseTo(y(0.5))
    expect(effects[0].at[1]).toBeCloseTo(y(0.25))
    expect(effects[0].rise).toBeCloseTo((60 * box.width) / 960)
    // The sky reaches the top of the tall shape, but still ends at the same horizon.
    expect(layers.sky.polygon[0]).toEqual([0, 0])
    expect(layers.sky.polygon[2][1]).toBeCloseTo(y(0.5))
    // Something that is only in the added part has a place there.
    const stones = placeIn({ layers: { stones: { polygon: [[0.2, 1.5]] } } }, grid, box).layers
      .stones
    expect(stones.polygon[0][1]).toBeCloseTo(y(1.5))
  })
})