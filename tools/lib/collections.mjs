/**
 * Collections in the second format: one item per picture or scene, with all its versions in
 * `variations`. See "Collections" in the README. Files in `store/` hold paths of this computer.
 */
import fs from 'node:fs'
import path from 'node:path'
import { nearestAspect } from '../../src/utils/aspects.ts'
import { readJson, writeJson } from './files.mjs'
import { LOCAL_STORE_DIR, ROOT } from './store.mjs'

const NSFW = /nsfw|nud(e|ity)|erotic|explicit/i
export const isClosed = (...labels) => labels.flat().some((label) => NSFW.test(String(label ?? '')))

export const isCollection = (registry) => String(registry?.version) === '2'

/** Every local collection, or the named one. NSFW and other formats are never among them. */
export function listCollections(name, dir = LOCAL_STORE_DIR) {
  if (isClosed(name)) throw new Error('the NSFW collection is not changed')
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('-local.json') && !isClosed(f))
  const all = files
    .map((f) => ({ name: f.replace('-local.json', ''), file: path.join(dir, f) }))
    .filter(({ file }) => isCollection(readJson(file)))
  if (!name) return all
  const found = all.filter((c) => c.name === name)
  if (!found.length) throw new Error(`there is no collection "${name}" in ${dir}`)
  return found
}

const sameKind = (a, b) => a.motion === b.motion && a.style === b.style && a.aspect === b.aspect

export function findVariation(item, motion, style, aspect) {
  return item.variations.find((v) => sameKind(v, { motion, style, aspect }))
}

export function toVariation(motion, style, { width, height }, url, more = {}) {
  return { motion, style, aspect: nearestAspect(width, height), width, height, url, ...more }
}

/** The untouched picture an item was made from: its original, or the poster of its clip. */
export function originalOf(item) {
  const real = item.variations.filter((v) => v.motion === 'static' && v.style === 'real')
  return real.find((v) => v.origin === 'original') ?? real.find((v) => v.origin === 'poster')
}

/**
 * Adds versions to an item, in place of those of the same kind, and saves. A new item needs
 * `base`. `outdated` picks older versions to take off the list. The file is read again first, so edits made during a long run are kept.
 */
export function saveVariations(file, id, variations, base, outdated = () => false) {
  const collection = readJson(file)
  if (!isCollection(collection)) throw new Error(`${path.basename(file)} has the first format`)
  let item = collection.items.find((i) => i.id === id)
  if (!item) {
    if (!base) throw new Error(`${path.basename(file)} has no item "${id}"`)
    collection.items.push((item = { variations: [] }))
  }
  const { variations: _, ...details } = base ?? {}
  Object.assign(item, { id, ...details })
  item.variations = [
    ...item.variations.filter((v) => !outdated(v) && !variations.some((next) => sameKind(v, next))),
    ...variations,
  ]
  collection.updatedAt = new Date().toISOString()
  writeJson(file, collection)
  return item
}

/** The local file of a collection, started from the shared one when it is new. */
export function localCollection(name) {
  const file = path.join(LOCAL_STORE_DIR, `${name}-local.json`)
  if (!fs.existsSync(file)) {
    const shared = readJson(path.join(ROOT, 'public', 'store', `${name}.json`))
    writeJson(file, { ...shared, items: [] })
  }
  return file
}