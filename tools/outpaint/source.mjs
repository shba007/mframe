/** Loads originals from the web or disk, with limits. */
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from '../lib/registry.mjs'
import { sniffFormat } from '../lib/raster.mjs'

// The app refuses larger pictures too.
export const MAX_BYTES = 50 * 1024 * 1024

async function download(url, timeoutMs) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'MFrame-Outpaint/2.0' },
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
    if (size > MAX_BYTES)
      throw Object.assign(new Error('the original is over 50 MB'), { permanent: true })
    chunks.push(chunk)
  }
  const expected = Number(resp.headers.get('content-length'))
  if (expected && !resp.headers.get('content-encoding') && expected !== size)
    throw new Error('the download was cut short')
  return Buffer.concat(chunks)
}

export async function loadSource(source, assetDir, { timeoutMs = 60_000, waitMs = 1000 } = {}) {
  if (typeof source !== 'string' || !source.trim()) throw new Error('the item has no url')
  let bytes
  if (/^https?:\/\//i.test(source)) {
    for (let attempt = 1; !bytes; attempt++) {
      try {
        bytes = await download(source, timeoutMs)
      } catch (err) {
        if (err.permanent || attempt === 3) throw err
        await new Promise((resolve) => setTimeout(resolve, waitMs * attempt))
      }
    }
  } else {
    const file = source.startsWith('/store/')
      ? path.join(ROOT, 'public', source)
      : path.resolve(assetDir, source)
    if (fs.statSync(file).size > MAX_BYTES) throw new Error('the original is over 50 MB')
    bytes = fs.readFileSync(file)
  }
  if (!sniffFormat(bytes)) throw new Error('the original is not a PNG, JPEG, WebP or AVIF image')
  return bytes
}