/** Loads pictures and clips from the web or disk, with limits. */
import fs from 'node:fs'
import path from 'node:path'
import { sniffFormat } from './raster.mjs'
import { ROOT } from './store.mjs'

// The app refuses larger pictures too.
const MAX_PICTURE = 50 * 1024 * 1024

const tooLarge = (limit) => `the original is over ${limit / 1024 / 1024} MB`

async function download(url, timeoutMs, limit) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'MFrame-Tools/3.0' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!resp.ok) {
    await resp.body?.cancel()
    throw Object.assign(new Error(`HTTP ${resp.status} for the original`), {
      permanent: resp.status < 500 && resp.status !== 429,
    })
  }
  const chunks = []
  let size = 0
  for await (const chunk of resp.body) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error(tooLarge(limit)), { permanent: true })
    chunks.push(chunk)
  }
  const expected = Number(resp.headers.get('content-length'))
  if (expected && !resp.headers.get('content-encoding') && expected !== size)
    throw new Error('the download was cut short')
  return Buffer.concat(chunks)
}

export async function loadBytes(
  source,
  assetDir,
  { limit = MAX_PICTURE, timeoutMs = 60_000, waitMs = 1000 } = {},
) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('the item has no url')
  let bytes
  if (/^https?:\/\//i.test(source)) {
    for (let attempt = 1; !bytes; attempt++) {
      try {
        bytes = await download(source, timeoutMs, limit)
      } catch (err) {
        if (err.permanent || attempt === 3) throw err
        await new Promise((resolve) => setTimeout(resolve, waitMs * attempt))
      }
    }
  } else {
    const file = source.startsWith('/store/')
      ? path.join(ROOT, 'public', source)
      : path.resolve(assetDir, source)
    if (fs.statSync(file).size > limit) throw new Error(tooLarge(limit))
    bytes = fs.readFileSync(file)
  }
  return bytes
}

/** The same for a picture, which is checked by what is in it. */
export async function loadPicture(source, assetDir, options) {
  const bytes = await loadBytes(source, assetDir, options)
  if (!sniffFormat(bytes)) throw new Error('the original is not a PNG, JPEG, WebP or AVIF image')
  return bytes
}