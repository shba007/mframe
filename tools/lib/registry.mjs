/** Registry and source-file handling shared by the optimization pipelines. */
import fs from 'node:fs'
import path from 'node:path'
import { LOCAL_STORE_DIR, ROOT } from './store.mjs'

const PUBLIC_STORE_DIR = path.join(ROOT, 'public', 'store')

export function resolveRegistryFile(regArg) {
  let file
  if (regArg.endsWith('.json') || regArg.includes('/') || regArg.includes('\\')) {
    file = path.resolve(ROOT, regArg)
  } else {
    // The local collection has the files of this computer, so it comes first.
    const names = [`${regArg}.json`, `${regArg}-local.json`]
    const local = names.map((n) => path.join(LOCAL_STORE_DIR, n)).find((f) => fs.existsSync(f))
    file = local ?? path.join(PUBLIC_STORE_DIR, `${regArg}.json`)
  }
  // `nature-local.json` shares `store/nature/`, so images are never stored twice.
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