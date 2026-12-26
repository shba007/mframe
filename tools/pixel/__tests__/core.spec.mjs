import { describe, expect, it } from 'vite-plus/test'
import { carryCore, cheapestPath, cutAlike, placeOf } from '../core.mjs'
import { PAINTED } from '../views.mjs'

const own = { width: 3840, height: 2560 }
const wide = PAINTED['16:9']
const paint = ({ width, height }, at) => {
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      data.fill(at(x, y), (y * width + x) * 3, (y * width + x) * 3 + 3)
  return { width, height, data }
}

describe('one drawing in every shape', () => {
  it('finds the wide picture in the other shapes', () => {
    expect(placeOf(own, wide, PAINTED['21:9'])).toMatchObject({ scale: 1, x: 300, y: 0 })
    const { scale, scene } = placeOf(own, wide, PAINTED['4:3'])
    expect(scale).toBeCloseTo(1600 / 1620, 3)
    expect(scene).toMatchObject({ left: 0, right: 1600 })
  })

  it('puts the very pixels of the drawing in, and fades to what is around it', () => {
    const size = PAINTED['21:9']
    const place = placeOf(own, wide, size)
    const photo = paint(size, (x) => 60 + ((x - 300) >> 4))
    const core = {
      photo: paint(wide, (x) => 60 + (x >> 4)),
      drawn: paint(wide, (x, y) => (x + y) % 90),
    }
    const out = carryCore(
      photo,
      core,
      place,
      true,
    )(
      paint(size, () => 200),
      60,
    )
    const at = (x, y) => out.data[(y * size.width + x) * 3]
    expect(at(1000, 500)).toBe((700 + 500) % 90)
    expect(at(1000, 0)).toBe(700 % 90)
    expect(at(100, 500)).toBe(200)
    expect(at(303, 500)).toBeGreaterThan(190)
  })

  it('goes around what is dear', () => {
    const cost = [0, 9, 9, 9, 0, 9, 9, 9, 0, 9, 0, 9]
    expect(cheapestPath(cost, 4, 3)).toEqual([0, 1, 2, 1])
  })

  it('joins two drawings where they look alike', () => {
    const size = { width: 200, height: 80 }
    // They only agree from 60 to 67.
    const inside = paint(size, (x) => (x >= 60 && x < 68 ? 50 : 200))
    const around = paint(size, () => 50)
    const box = { left: 20, top: 0, right: 200, bottom: 80 }
    const share = cutAlike(inside, around, box, { reach: 80, fade: 4 })
    const row = 40 * 200
    expect([share[row + 10], share[row + 40], share[row + 59]]).toEqual([0, 0, 0])
    expect([share[row + 70], share[row + 199]]).toEqual([1, 1])
  })

  it('leaves a shape alone that shows another picture', () => {
    const size = PAINTED['21:9']
    const core = { photo: paint(wide, () => 20), drawn: paint(wide, () => 20) }
    expect(
      carryCore(
        paint(size, () => 200),
        core,
        placeOf(own, wide, size),
        true,
      ),
    ).toBe(null)
  })
})