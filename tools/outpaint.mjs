#!/usr/bin/env node
/**
 * MFrame Outpaint Pipeline. The stages live in `tools/outpaint/`; see `--help`.
 * RUNE_API_KEY comes from the environment or `.env` and is never printed.
 *
 *   bun tools/outpaint.mjs --registry curated
 *   bun tools/outpaint.mjs --bulk --dry-run
 */
import fs from 'node:fs'
import path from 'node:path'
import { LOCAL_STORE_DIR, resolveRegistryFile } from './lib/registry.mjs'
import { HELP, parseArgs } from './outpaint/args.mjs'
import { requireModel } from './outpaint/model.mjs'
import { processRegistry } from './outpaint/pipeline.mjs'
import { createBackup, lockStore } from './outpaint/store.mjs'

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) return console.log(HELP)

  const names = opts.bulk
    ? fs
        .readdirSync(LOCAL_STORE_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => path.join('store', f))
    : [opts.registry]
  const registries = names.toSorted().map(resolveRegistryFile)
  for (const { file } of registries)
    if (!fs.existsSync(file)) throw new Error(`Registry file not found: ${file}`)

  const offline = opts.dryRun || opts.downloadOnly
  if (!offline) await requireModel(opts)
  const unlock = opts.dryRun ? () => {} : lockStore(LOCAL_STORE_DIR)
  process.once('SIGINT', () => {
    unlock()
    process.exit(130)
  })
  const backup = createBackup(LOCAL_STORE_DIR)
  const total = { made: 0, ready: 0, skipped: 0, failed: [] }
  const missing = new Set(opts.ids)
  try {
    for (const registry of registries) {
      const result = await processRegistry(registry, opts, backup)
      for (const key of ['made', 'ready', 'skipped']) total[key] += result[key]
      total.failed.push(...result.failed)
      for (const id of result.found) missing.delete(id)
    }
  } finally {
    unlock()
    if (backup.dir()) console.log(`\nReplaced files are in ${backup.dir()}`)
  }
  console.log(
    `\n${opts.dryRun ? 'To make' : 'Made'}: ${total.made}, already up to date: ${total.ready}, ` +
      `left alone (NSFW, live): ${total.skipped}, failed: ${total.failed.length}` +
      (total.failed.length ? ` (${total.failed.join(', ')})` : ''),
  )
  if (missing.size) console.log(`Not found: ${[...missing].join(', ')}`)
  if (total.failed.length || missing.size) process.exitCode = 1
}

main().catch((err) => {
  console.error(`\nOutpaint pipeline failed: ${err.message}`)
  process.exitCode = 1
})