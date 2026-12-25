/** Turns image files into plain RGB pixels and back, through ffmpeg. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const MAX_PIXELS = 100_000_000
const MIN_SIDE = 64
const MAX_BUFFER = 1024 * 1024 * 1024

function run(program, args, input) {
  try {
    return execFileSync(program, args, { input, maxBuffer: MAX_BUFFER, stdio: 'pipe' })
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`${program} is not installed or not on PATH`)
    const detail = String(err.stderr ?? '')
      .trim()
      .split('\n')
      .pop()
    throw new Error(`${program} could not read the image: ${detail || err.message}`)
  }
}

/** The real format from the file's first bytes; names and headers can be wrong. */
export function sniffFormat(bytes) {
  const ascii = (from, to) => bytes.toString('latin1', from, to)
  if (bytes.length < 16) return null
  if (bytes.readUInt32BE(0) === 0x89504e47) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp'
  if (ascii(4, 8) === 'ftyp' && /avif|avis|mif1/.test(ascii(8, 32))) return 'avif'
  return null
}

/** EXIF orientation (1..8) of a JPEG; 1 when there is none. */
export function exifOrientation(bytes) {
  if (sniffFormat(bytes) !== 'jpg') return 1
  let at = 2
  while (at + 4 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]
    const length = bytes.readUInt16BE(at + 2)
    if (marker === 0xda || length < 2) return 1
    if (marker === 0xe1 && bytes.toString('latin1', at + 4, at + 8) === 'Exif') {
      const tiff = bytes.subarray(at + 10, at + 2 + length)
      if (tiff.length < 14) return 1
      const little = tiff.toString('latin1', 0, 2) === 'II'
      const u16 = (i) => (little ? tiff.readUInt16LE(i) : tiff.readUInt16BE(i))
      const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4)
      if (ifd + 2 > tiff.length) return 1
      for (let i = 0, entry = ifd + 2; i < u16(ifd) && entry + 10 <= tiff.length; i++) {
        if (u16(entry) === 0x0112) {
          const value = u16(entry + 8)
          return value >= 1 && value <= 8 ? value : 1
        }
        entry += 12
      }
      return 1
    }
    at += 2 + length
  }
  return 1
}

const ROTATE = {
  2: 'hflip',
  3: 'hflip,vflip',
  4: 'vflip',
  5: 'transpose=0',
  6: 'transpose=1',
  7: 'transpose=3',
  8: 'transpose=2',
}

function readPam(buf) {
  const end = buf.indexOf('ENDHDR\n')
  if (end < 0) throw new Error('ffmpeg returned no picture')
  const header = buf.toString('latin1', 0, end)
  const field = (name) => Number(new RegExp(`${name} (\\d+)`).exec(header)?.[1])
  return { width: field('WIDTH'), height: field('HEIGHT'), rgba: buf.subarray(end + 7) }
}

/** Puts see-through pixels on the average colour of the visible ones. */
function flatten({ width, height, rgba }) {
  const count = width * height
  const data = Buffer.allocUnsafe(count * 3)
  const sum = [0, 0, 0]
  let weight = 0
  for (let i = 0; i < count; i++) {
    const a = rgba[i * 4 + 3]
    weight += a
    for (let c = 0; c < 3; c++) sum[c] += rgba[i * 4 + c] * a
  }
  const back = sum.map((v) => (weight ? v / weight : 0))
  for (let i = 0; i < count; i++) {
    const a = rgba[i * 4 + 3] / 255
    for (let c = 0; c < 3; c++)
      data[i * 3 + c] = Math.round(rgba[i * 4 + c] * a + back[c] * (1 - a))
  }
  return { width, height, data }
}

/** Decodes PNG, JPEG, WebP or AVIF bytes, upright and without transparency. */
export function decodeImage(bytes) {
  const format = sniffFormat(bytes)
  if (!format) throw new Error('not a PNG, JPEG, WebP or AVIF image')
  // A file, because AVIF cannot be read from a pipe.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mframe-raster-'))
  const file = path.join(dir, `in.${format}`)
  try {
    fs.writeFileSync(file, bytes)
    const probe = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height']
    const [w, h] = run('ffprobe', [...probe, '-of', 'csv=p=0', file])
      .toString()
      .split(',')
      .map(Number)
    if (!(w > 0 && h > 0)) throw new Error('the image has no size')
    if (w * h > MAX_PIXELS) throw new Error(`the image is too large (${w}×${h})`)
    if (Math.min(w, h) < MIN_SIDE) throw new Error(`the image is too small (${w}×${h})`)
    const turn = ROTATE[exifOrientation(bytes)]
    const pam = run('ffmpeg', [
      '-v',
      'error',
      '-xerror',
      '-noautorotate',
      '-i',
      file,
      '-frames:v',
      '1',
      ...(turn ? ['-vf', turn] : []),
      '-f',
      'image2pipe',
      '-c:v',
      'pam',
      '-pix_fmt',
      'rgba',
      '-',
    ])
    return { ...flatten(readPam(pam)), format }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const rawInput = ({ width, height }) =>
  `-v error -f rawvideo -pix_fmt rgb24 -s ${width}x${height} -i -`.split(' ')

export function resizeImage(image, width, height) {
  if (image.width === width && image.height === height) return image
  const scale = `scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int`
  const out = ['-vf', scale, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']
  return { width, height, data: run('ffmpeg', [...rawInput(image), ...out], image.data) }
}

export function encodePng(image) {
  const out = ['-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-pix_fmt', 'rgb24', '-']
  return run('ffmpeg', [...rawInput(image), ...out], image.data)
}

/** A small file of high quality, for photos whose exact pixels are kept elsewhere. */
export function encodeJpeg(image) {
  const out = '-frames:v 1 -f image2pipe -c:v mjpeg -q:v 2 -pix_fmt yuvj444p -'.split(' ')
  return run('ffmpeg', [...rawInput(image), ...out], image.data)
}