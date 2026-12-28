// @vitest-environment node
import { describe, expect, it } from 'vite-plus/test'
import { compose, findCopy } from '../composite.mjs'
import { BARS, drawCanvas, planLayout } from '../plan.mjs'
import {
  decodeImage,
  encodePng,
  exifOrientation,
  resizeImage,
  sniffFormat,
} from '../../lib/raster.mjs'
import { checkPainted, checkResult } from '../verify.mjs'
import { encodeAs, fakeModel, hasFfmpeg, scene } from './helpers.mjs'

/** Adds an EXIF block that says how the camera was held. */
function withOrientation(jpeg, value) {
  const tiff = Buffer.from(
    '4949 2a00 08000000 0100 1201 0300 01000000 0000 0000 00000000'.replaceAll(' ', ''),
    'hex',
  )
  tiff.writeUInt16LE(value, 18)
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const head = Buffer.from([0xff, 0xe1, 0, body.length + 2])
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)])
}

describe.skipIf(!hasFfmpeg)('decodeImage', () => {
  it.each(['png', 'jpg', 'webp', 'avif'])('reads %s by its content', (ext) => {
    const args =
      ext === 'avif' ? ['-c:v', 'libaom-av1', '-cpu-used', '8', '-still-picture', '1'] : []
    const bytes = encodeAs(scene(128, 96), ext, args)
    expect(sniffFormat(bytes)).toBe(ext)
    expect(decodeImage(bytes)).toMatchObject({ width: 128, height: 96, format: ext })
  })

  it('turns a photo upright as its EXIF data says', () => {
    const image = scene(128, 96)
    image.data.fill(0, 0, 128 * 48 * 3) // dark upper half
    const bytes = withOrientation(encodeAs(image, 'jpg', ['-q:v', '2']), 6)
    expect(exifOrientation(bytes)).toBe(6)
    const upright = decodeImage(bytes)
    expect([upright.width, upright.height]).toEqual([96, 128])
    // Turned clockwise, the upper half is now on the right.
    expect(upright.data[(64 * 96 + 90) * 3]).toBeLessThan(40)
    expect(upright.data[(64 * 96 + 5) * 3]).toBeGreaterThan(60)
  })

  it('fills see-through parts with the picture’s own colour', () => {
    const cut = encodeAs(scene(96, 96), 'png', [
      '-vf',
      "format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*gt(X,48)'",
    ])
    const { data } = decodeImage(cut)
    expect(data[0]).toBeGreaterThan(80)
    expect(data[0]).toBeGreaterThan(data[2])
  })

  it('refuses broken, foreign and tiny files', () => {
    const png = encodePng(scene(128, 96))
    expect(() => decodeImage(png.subarray(0, png.length / 2))).toThrow(/could not read|no size/)
    expect(() => decodeImage(Buffer.from('<!DOCTYPE html><html></html>'))).toThrow(/not a PNG/)
    expect(() => decodeImage(Buffer.alloc(0))).toThrow(/not a PNG/)
    expect(() => decodeImage(encodePng(scene(20, 20)))).toThrow(/too small/)
  })
})

describe.skipIf(!hasFfmpeg)('joining and checking', () => {
  const target = { width: 640, height: 360 }
  const original = scene(480, 480)
  const plan = planLayout(original, target)
  const own = resizeImage(original, plan.box.width, plan.box.height)
  const [bar] = BARS
  const png = encodePng(drawCanvas(own, plan, bar))
  const paint = (change) => decodeImage(fakeModel({ png }, change))

  it('keeps every pixel of the original away from the seams', () => {
    const painted = paint()
    expect(checkPainted(painted, own, plan, bar)).toEqual([])
    const { image, report } = compose(own, painted, plan)
    expect(checkResult(decodeImage(encodePng(image)), own, plan, report)).toEqual([])
    const middle = (180 * 640 + 320) * 3
    const inOwn = ((180 - plan.box.y) * plan.box.width + 320 - plan.box.x) * 3
    expect(image.data.subarray(middle, middle + 3)).toEqual(own.data.subarray(inOwn, inOwn + 3))
  })

  it('lines up a copy that the model moved, and corrects its tone', () => {
    const { report } = compose(own, paint({ shift: 6, gain: 0.9 }), plan)
    expect(report.move.dx).toBeCloseTo(6, 0)
    expect(report.move.dy).toBeCloseTo(6, 0)
    expect(report.seam.ghost).toBeLessThan(4)
  })

  it('brings back colours that the model made greyer', () => {
    const painted = paint()
    for (let i = 0; i < painted.data.length; i += 3) {
      const mean = (painted.data[i] + painted.data[i + 1] + painted.data[i + 2]) / 3
      for (let c = 0; c < 3; c++) painted.data[i + c] = painted.data[i + c] * 0.7 + mean * 0.3
    }
    expect(compose(own, painted, plan).report.seam.ghost).toBeLessThan(4)
  })

  it('notices bars that were left, lost colour and a wrong size', () => {
    expect(checkPainted(paint({ fill: false }), own, plan, bar)).toContain(
      'the white bars were not filled',
    )
    expect(checkPainted(paint({ grey: true }), own, plan, bar)).toContain(
      'the model lost the colours',
    )
    expect(checkPainted(scene(640, 360), own, plan, bar)[0]).toMatch(/wrong size/)
  })

  it('notices a second copy of the original in the added part', () => {
    const source = scene(1080, 720)
    const tall = planLayout(source, { width: 1080, height: 2400 })
    const other = resizeImage(scene(400, 900, 99), 1080, 2400)
    expect(findCopy(source, other, tall)).toBeLessThan(0.25)
    source.data.copy(other.data, 1620 * 1080 * 3)
    expect(findCopy(source, other, tall)).toBeGreaterThan(0.9)
  })

  describe('the seam', () => {
    // A tall picture of which the middle is the original, so the right answer is known.
    const whole = scene(320, 640, 11)
    const tall = {
      target: { width: 320, height: 640 },
      canvas: { width: 320, height: 640 },
      margin: { x: 0, y: 0 },
      axis: 'y',
      box: { x: 0, y: 220, width: 320, height: 200 },
    }
    const middle = {
      width: 320,
      height: 200,
      data: Buffer.from(whole.data.subarray(220 * 320 * 3, 420 * 320 * 3)),
    }
    /** The whole picture with every pixel taken from where `from` says. */
    const redraw = (from) => {
      const data = Buffer.alloc(whole.data.length)
      for (let y = 0; y < 640; y++)
        for (let x = 0; x < 320; x++) {
          const [u, v] = from(x, y).map(Math.round)
          const at = (Math.min(639, Math.max(0, v)) * 320 + Math.min(319, Math.max(0, u))) * 3
          whole.data.copy(data, (y * 320 + x) * 3, at, at + 3)
        }
      return { ...whole, data }
    }
    const judge = (painted) => {
      const { image, report } = compose(middle, painted, tall)
      return { ...report.seam, problems: checkResult(image, middle, tall, report).join() }
    }

    it('accepts fine detail that is only a pixel or so off', () => {
      const speckled = redraw((x, y) => [x + Math.sin(y * 1.7 + x), y + Math.cos(x * 1.3)])
      expect(judge(speckled).problems).toBe('')
    })

    it('undoes different small shifts at the two seams', () => {
      const bent = redraw((x, y) => [x + (y < 320 ? 5 : -5), y])
      const { image, report } = compose(middle, bent, tall)
      expect(report.seam.ghost).toBeLessThan(4)
      // Just above the original, the added part is where the whole picture has it.
      let off = 0
      for (let i = 210 * 320 * 3; i < 218 * 320 * 3; i++)
        off += Math.abs(image.data[i] - whole.data[i]) / (8 * 320 * 3)
      expect(off).toBeLessThan(4)
    })

    /** The picture with a mean of the pixels up to `r` away. */
    const soften = (r) => {
      const data = Buffer.alloc(whole.data.length)
      for (let y = 0; y < 640; y++)
        for (let x = 0; x < 320; x++)
          for (let c = 0; c < 3; c++) {
            let sum = 0
            for (let v = y - r; v <= y + r; v++)
              for (let u = x - r; u <= x + r; u++)
                sum +=
                  grainy.data[
                    (Math.min(639, Math.max(0, v)) * 320 + Math.min(319, Math.max(0, u))) * 3 + c
                  ]
            data[(y * 320 + x) * 3 + c] = sum / (2 * r + 1) ** 2
          }
      return { ...whole, data }
    }
    // Leaves and stone are full of fine detail, unlike the blocks of the plain scene.
    const grainy = { ...whole, data: Buffer.from(whole.data) }
    let next = 5
    for (let i = 0; i < grainy.data.length; i += 3) {
      next = (next * 48271) % 2147483647
      for (let c = 0; c < 3; c++)
        grainy.data[i + c] = Math.min(255, Math.max(0, grainy.data[i + c] + (next % 41) - 20))
    }
    const sharp = {
      ...middle,
      data: Buffer.from(grainy.data.subarray(220 * 320 * 3, 420 * 320 * 3)),
    }

    it('gives a soft added part the sharpness of the original', () => {
      const faded = soften(1)
      // Half as sharp, as the model draws it.
      for (let i = 0; i < faded.data.length; i++)
        faded.data[i] = Math.round((faded.data[i] + grainy.data[i]) / 2)
      const { image, report } = compose(sharp, faded, tall)
      expect(report.detail.top.fine).toBeGreaterThan(1.5)
      expect(checkResult(image, sharp, tall, report)).toEqual([])
      const fine = (y) => {
        let sum = 0
        for (let i = y * 320 * 3; i < (y + 10) * 320 * 3 - 3; i++)
          sum += Math.abs(image.data[i] - image.data[i + 3]) / (10 * 320 * 3)
        return sum
      }
      expect(fine(205) / fine(260)).toBeGreaterThan(0.75)
    })

    it('notices an added part that stays blurry', () => {
      const { image, report } = compose(sharp, soften(3), tall)
      expect(checkResult(image, sharp, tall, report).join()).toMatch(/is blurry/)
    })

    it('notices shapes that do not meet, and a picture cut along the seam', () => {
      const inside = (y) => y >= 244 && y < 396
      expect(judge(redraw((x, y) => [inside(y) ? x : 319 - x, y])).problems).toMatch(/do not meet/)
      const own = (y) => y >= 220 && y < 420
      expect(judge(redraw((x, y) => [own(y) ? x : 319 - x, y])).problems).toMatch(/a line runs/)
    })
  })

  it('notices a different picture and a changed original', () => {
    const blank = {
      ...plan.canvas,
      data: Buffer.alloc(plan.canvas.width * plan.canvas.height * 3, 90),
    }
    const other = compose(own, blank, plan)
    expect(checkResult(other.image, own, plan, other.report).join()).toMatch(/changed the original/)
    const { image, report } = compose(own, paint(), plan)
    image.data[(180 * 640 + 320) * 3] ^= 1
    expect(checkResult(image, own, plan, report)).toContain('the original is not intact')
  })
})