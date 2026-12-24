/** Saves art frames as a video or a picture. Pixels are only ever repeated, never mixed. */
import fs from 'node:fs'
import { once } from 'node:events'
import { spawn, spawnSync } from 'node:child_process'
import { FFMPEG } from '../lib/ffmpeg.mjs'

export function toRgbBytes(pixels, palette) {
  const out = Buffer.allocUnsafe(pixels.length * 3)
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b] = palette.rgb[pixels[i]]
    out[i * 3] = r
    out[i * 3 + 1] = g
    out[i * 3 + 2] = b
  }
  return out
}

export function enlarge({ width, height, data }, scale) {
  const out = Buffer.allocUnsafe(data.length * scale * scale)
  const line = Buffer.allocUnsafe(width * scale * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++)
      for (let i = 0; i < scale; i++)
        data.copy(line, (x * scale + i) * 3, (y * width + x) * 3, (y * width + x) * 3 + 3)
    for (let j = 0; j < scale; j++) line.copy(out, (y * scale + j) * line.length)
  }
  return { width: width * scale, height: height * scale, data: out }
}

/**
 * Every art frame is held for two video frames, so the video plays at an even pace.
 * Without a `palette`, `frame` returns RGB bytes.
 */
export async function encodeLoop(file, { width, height, palette, fps, scale, count, frame }) {
  const part = `${file}.part.mp4`
  const filter =
    `scale=${width * scale}:${height * scale}:flags=neighbor+accurate_rnd+full_chroma_int:` +
    `out_color_matrix=bt709:out_range=tv,format=yuv420p`
  const args = [
    ...`-y -v error -f rawvideo -pix_fmt rgb24 -s ${width}x${height} -r ${fps} -i -`.split(' '),
    '-vf',
    filter,
    ...`-r ${fps * 2} -an -c:v libx264 -preset slow`.split(' '),
    ...'-crf 15 -tune animation -profile:v high -g 48 -movflags +faststart'.split(' '),
    ...'-colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv'.split(' '),
    part,
  ]
  const child = spawn(FFMPEG, args, { stdio: ['pipe', 'ignore', 'pipe'] })
  let problem = ''
  child.stderr.on('data', (d) => (problem += d))
  child.stdin.on('error', () => {})
  const closed = once(child, 'close')
  for (let i = 0; i < count; i++)
    if (!child.stdin.write(palette ? toRgbBytes(frame(i), palette) : frame(i)))
      await Promise.race([once(child.stdin, 'drain'), closed])
  child.stdin.end()
  const [code] = await closed
  if (code !== 0) {
    fs.rmSync(part, { force: true })
    throw new Error(`ffmpeg could not save the video: ${problem.trim().split('\n').pop()}`)
  }
  fs.renameSync(part, file)
}

/** Reads a loop back as `count` pictures of the art grid, each cell averaged. */
export function decodeLoop(file, { width, height, fps, count }) {
  const filter =
    `fps=${fps},scale=${width}:${height}:flags=area+accurate_rnd+full_chroma_int:` +
    `in_color_matrix=bt709,format=rgb24`
  const args = ['-v', 'error', '-i', file, '-vf', filter, '-f', 'rawvideo', '-']
  const { stdout, status } = spawnSync(FFMPEG, args, { maxBuffer: 2 ** 31 - 1 })
  const size = width * height * 3
  if (status !== 0 || stdout.length !== size * count)
    throw new Error(`the video has ${stdout.length / size} pictures instead of ${count}`)
  return Array.from({ length: count }, (_, i) => stdout.subarray(i * size, (i + 1) * size))
}