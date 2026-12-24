/** Registry and source-file handling shared by the optimization pipelines. */
import fs from 'node:fs'
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '../..')
const PUBLIC_STORE_DIR = path.join(ROOT, 'public', 'store')
export const LOCAL_STORE_DIR = path.join(ROOT, 'store')

export function resolveRegistryFile(regArg) {
  let file
  if (regArg.endsWith('.json') || regArg.includes('/') || regArg.includes('\\')) {
    file = path.resolve(ROOT, regArg)
  } else {
    const local = path.join(LOCAL_STORE_DIR, `${regArg}.json`)
    file = fs.existsSync(local) ? local : path.join(PUBLIC_STORE_DIR, `${regArg}.json`)
  }
  // `curated-local.json` shares `store/curated/`, so images are never stored twice.
  const name = path.basename(file, '.json').replace(/-local$/, '')
  // Committed registries stay portable: local paths are saved to a copy under store/.
  const outFile =
    path.dirname(file) === PUBLIC_STORE_DIR
      ? path.join(LOCAL_STORE_DIR, `${name}-local.json`)
      : file
  return { name, file, outFile, assetDir: path.join(LOCAL_STORE_DIR, name) }
}

/** Starts from the local copy, keeping its framing and variants, and adds new items. */
export function mergeLocalCopy(registry, file, outFile) {
  if (outFile === file || !fs.existsSync(outFile)) return registry
  const local = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  const known = new Set(local.items.map((i) => i.id))
  local.items.push(...registry.items.filter((i) => !known.has(i.id)))
  local.icon ??= registry.icon
  return local
}

/**
 * Lightweight pure-JS image dimension reader for PNG and JPEG buffers.
 */
export function detectImageSize(buf) {
  // PNG signature + IHDR chunk
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
      ext: 'png',
      mime: 'image/png',
    }
  }
  // JPEG SOF0/SOF1/SOF2 marker scan
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break
      const marker = buf[i + 1]
      const len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xc3) {
        return {
          height: buf.readUInt16BE(i + 5),
          width: buf.readUInt16BE(i + 7),
          ext: 'jpg',
          mime: 'image/jpeg',
        }
      }
      if (len < 2) break
      i += 2 + len
    }
    return { width: 0, height: 0, ext: 'jpg', mime: 'image/jpeg' }
  }
  return { width: 0, height: 0, ext: 'png', mime: 'image/png' }
}

export async function loadSourceBytes(source, assetDir) {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    const resp = await fetch(source, { headers: { 'User-Agent': 'MFrame-Outpaint/1.0' } })
    if (!resp.ok) throw new Error(`HTTP ${resp.status} downloading ${source}`)
    return Buffer.from(await resp.arrayBuffer())
  }
  if (source.startsWith('/store/')) {
    const localPath = path.join(ROOT, 'public', source.replace(/^\/+/, ''))
    return fs.readFileSync(localPath)
  }
  const resolved = path.isAbsolute(source) ? source : path.resolve(assetDir, source)
  return fs.readFileSync(resolved)
}