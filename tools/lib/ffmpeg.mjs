/** Finds ffmpeg: FFMPEG wins, then a copy unpacked into tools/bin, then PATH. */
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from './registry.mjs'

const BUNDLED = path.join(ROOT, 'tools', 'bin', 'ffmpeg.exe')
export const FFMPEG =
  process.env.FFMPEG ||
  (process.platform === 'win32' && fs.existsSync(BUNDLED) ? BUNDLED : 'ffmpeg')