import { spawnSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decodeImage, encodePng } from '../../lib/raster.mjs'

export const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0

/** A colourful picture with detail everywhere, so shifts and crops can be noticed. */
export function scene(width, height, seed = 7) {
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3
      const wave = Math.sin(x / 31) * 30 + Math.cos(y / 23) * 30 + Math.sin((x + y) / 57) * 25
      data[i] = 150 + wave
      data[i + 1] = 105 + wave * 0.8
      data[i + 2] = 70 + wave * 0.5
    }
  // Blocks at random places, as real pictures do not repeat themselves.
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n
  for (let block = 0; block < (width * height) / 2000; block++) {
    const [w, h, tone] = [8 + random(50), 8 + random(40), random(90) - 45]
    const [left, top] = [random(Math.max(1, width - w)), random(Math.max(1, height - h))]
    for (let y = top; y < Math.min(height, top + h); y++)
      for (let i = (y * width + left) * 3; i < (y * width + Math.min(width, left + w)) * 3; i++)
        data[i] = Math.max(1, Math.min(254, data[i] + tone))
  }
  return { width, height, data }
}

/** Stands in for the model: continues the picture into the bars by mirroring it. */
export function fakeModel({ png }, change = {}) {
  const { shift = 0, gain = 1, grey = false, fill = true } = change
  const { width, height, data } = decodeImage(png)
  const isBar = (x, y) => {
    const i = (y * width + x) * 3
    return data[i] === data[i + 1] && data[i + 1] === data[i + 2] && [0, 128, 255].includes(data[i])
  }
  const mid = { x: width >> 1, y: height >> 1 }
  let [left, right, top, bottom] = [0, width - 1, 0, height - 1]
  while (isBar(left, mid.y)) left++
  while (isBar(right, mid.y)) right--
  while (isBar(mid.x, top)) top++
  while (isBar(mid.x, bottom)) bottom--
  const fold = (v, lo, hi) => {
    const span = hi - lo + 1
    const at = (((v - lo) % (2 * span)) + 2 * span) % (2 * span)
    return lo + (at < span ? at : 2 * span - 1 - at)
  }
  const out = Buffer.alloc(data.length)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const sx = fill ? fold(x - shift, left, right) : x
      const sy = fill ? fold(y - shift, top, bottom) : y
      const from = (sy * width + sx) * 3
      const mean = (data[from] + data[from + 1] + data[from + 2]) / 3
      for (let c = 0; c < 3; c++)
        out[(y * width + x) * 3 + c] = Math.min(255, (grey ? mean : data[from + c]) * gain)
    }
  return encodePng({ width, height, data: out })
}

/** Encodes a picture in another format through ffmpeg. */
export function encodeAs(image, ext, args = []) {
  const dir = tempDir()
  const [a, b] = [path.join(dir, 'a.png'), path.join(dir, `b.${ext}`)]
  fs.writeFileSync(a, encodePng(image))
  execFileSync('ffmpeg', ['-v', 'error', '-i', a, ...args, b])
  const bytes = fs.readFileSync(b)
  fs.rmSync(dir, { recursive: true })
  return bytes
}

export const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mframe outpaint test '))