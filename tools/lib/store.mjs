/**
 * Where everything in `store/` is. All tools ask here, so there is one rule:
 *
 *   store/<collection>-local.json                               the collection
 *   store/<collection>/<id>/<motion>-<style>-<shape>.<ext>      a version of a wallpaper
 *   store/<collection>/<id>/original.<ext>                      the untouched picture
 *   store/_work/                                                drafts and state, can be made again
 *   store/_backups/<date>-<what>/                               what was replaced
 */
import path from 'node:path'

export const ROOT = path.resolve(import.meta.dirname, '../..')
// Local pictures and collections: gitignored, never bundled.
export const LOCAL_STORE_DIR = path.join(ROOT, 'store')
const WORK = '_work'
const BACKUPS = '_backups'

export const itemDir = (collection, id, store = LOCAL_STORE_DIR) => path.join(store, collection, id)

/** `static-real-16x9.png`: the file of one version, without its folder. */
export const versionName = ({ motion, style, aspect }, extension) =>
  `${motion}-${style}-${aspect.replace(':', 'x')}.${extension}`

export const versionFile = (collection, id, kind, extension, store) =>
  path.join(itemDir(collection, id, store), versionName(kind, extension))

export const originalFile = (collection, id, extension, store) =>
  path.join(itemDir(collection, id, store), `original.${extension}`)

/** Drafts, paintings and proofs of one piece of pixel art. */
export const pixelWorkDir = (id) => path.join(LOCAL_STORE_DIR, WORK, 'pixel', id)

/** What the outpaint tool made each file of a collection from. */
export const outpaintState = (collection, store = LOCAL_STORE_DIR) =>
  path.join(store, WORK, 'outpaint', `${collection}.json`)

/** `2026-12-24-181530-outpaints` */
export function backupDir(what, stamp = new Date(), store = LOCAL_STORE_DIR) {
  const [day, time] = stamp.toISOString().slice(0, 19).split('T')
  return path.join(store, BACKUPS, `${day}-${time.replaceAll(':', '')}-${what}`)
}