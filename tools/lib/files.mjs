/** Files on disk: nothing is overwritten without a backup, and nothing is left half written. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function writeAtomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value, null, 2) + '\n')

export function readJson(file, fallback) {
  if (fallback !== undefined && !fs.existsSync(file)) return fallback
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${path.basename(file)} is not valid JSON: ${err.message}`)
  }
}

/** Only one run at a time may change the store. A lock left by a crash is taken over. */
export function lockStore(dir) {
  const file = path.join(dir, '.tools.lock')
  fs.mkdirSync(dir, { recursive: true })
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch (err) {
      return err.code === 'EPERM'
    }
  }
  if (fs.existsSync(file)) {
    const pid = Number(fs.readFileSync(file, 'utf8'))
    if (pid > 0 && pid !== process.pid && alive(pid))
      throw new Error(`Another tool is working in the store (process ${pid}).`)
    fs.rmSync(file, { force: true })
  }
  fs.writeFileSync(file, String(process.pid), { flag: 'wx' })
  return () => fs.rmSync(file, { force: true })
}

/** Moves replaced files into one dated folder per run, made when it is first needed. */
export function createBackup(storeDir, stamp = new Date()) {
  const name = stamp.toISOString().slice(0, 19).replace(/[T:]/g, '-')
  const dir = path.join(storeDir, `_removed-${name}-outpaints`)
  let used = false
  const place = (sub, file) => {
    used = true
    const to = path.join(dir, sub)
    fs.mkdirSync(to, { recursive: true })
    const { name: base, ext } = path.parse(file)
    let target = path.join(to, base + ext)
    for (let n = 2; fs.existsSync(target); n++) target = path.join(to, `${base}-${n}${ext}`)
    return target
  }
  return {
    dir: () => (used ? dir : null),
    move(sub, file) {
      if (fs.existsSync(file)) fs.renameSync(file, place(sub, file))
    },
    copyOnce(file) {
      if (fs.existsSync(file) && !fs.existsSync(path.join(dir, path.basename(file))))
        fs.copyFileSync(file, place('', file))
    },
  }
}