#!/usr/bin/env node
/**
 * MFrame Variations: shows which versions of every wallpaper are missing, and makes the ones
 * that can be made honestly. RUNE_API_KEY comes from the environment or `.env`.
 *
 *   bun tools/variations.mjs
 *   bun tools/variations.mjs fill --id alpine-valley-glow
 */
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { listCollections } from './lib/collections.mjs'
import { lockStore, readJson, requireSpace } from './lib/files.mjs'
import { FatalError, SERVER_OPTIONS, requireModel, serverFrom } from './lib/image-server.mjs'
import { LOCAL_STORE_DIR } from './lib/store.mjs'
import { KINDS, listTasks, makeTask } from './variations/tasks.mjs'

const HELP = `MFrame Variations

  bun tools/variations.mjs [options]        Show what is missing and what can be made
  bun tools/variations.mjs fill [options]   Make it. Can be stopped and started again

  --collection <name>  Only this collection
  --id <id>[,<id>]     Only these wallpapers
  --kind <kind>[,...]  Only ${Object.keys(KINDS).join(', ')}
  --api-base <url>     (default: OUTPAINT_API_BASE in .env)
  --timeout-ms <n>     Longest wait for one picture (default: 600000)

${Object.entries(KINDS)
  .map(([name, what]) => `  ${name.padEnd(9)} ${what}`)
  .join('\n')}

The NSFW collection is never touched.
`

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      collection: { type: 'string' },
      id: { type: 'string' },
      kind: { type: 'string' },
      ...SERVER_OPTIONS,
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || (positionals.length && positionals[0] !== 'fill')) return console.log(HELP)
  const fill = positionals[0] === 'fill'
  const ids = values.id?.split(',')
  const kinds = values.kind?.split(',') ?? Object.keys(KINDS)
  for (const kind of kinds) if (!KINDS[kind]) throw new Error(`unknown kind "${kind}"`)
  const context = {
    server: serverFrom(values),
    log: console.log,
  }

  const collections = listCollections(values.collection)
  const wanted = collections.flatMap((c) =>
    readJson(c.file)
      .items.filter((i) => !ids || ids.includes(i.id))
      .map((i) => ({ ...c, id: i.id })),
  )
  if (!wanted.length) throw new Error('no such wallpaper')
  const read = ({ file, id }) => readJson(file).items.find((i) => i.id === id)

  if (!fill) {
    let count = 0
    for (const one of wanted) {
      const item = read(one)
      const { tasks, never } = listTasks(item)
      count += tasks.length
      console.log(`\n${one.name}:${one.id} has ${item.variations.length}`)
      for (const kind of kinds) {
        const shapes = tasks.filter((t) => t.kind === kind).map((t) => t.aspect)
        if (shapes.length) console.log(`  can be made (${kind}): ${shapes.join(' ')}`)
      }
      for (const reason of never) console.log(`  cannot be made: ${reason}`)
    }
    return console.log(`\n${count} versions can be made with: bun tools/variations.mjs fill`)
  }

  requireSpace(LOCAL_STORE_DIR, 500)
  const unlock = lockStore(LOCAL_STORE_DIR)
  let [made, bytes] = [0, 0]
  const failed = []
  try {
    if (kinds.includes('outpaint')) await requireModel(context.server)
    // Kind by kind: later ones build on earlier ones.
    for (const kind of kinds)
      for (const one of wanted) {
        const tasks = listTasks(read(one)).tasks.filter((t) => t.kind === kind)
        if (!tasks.length) continue
        console.log(`[${one.name}] ${one.id}: ${kind} ${tasks.map((t) => t.aspect).join(' ')}`)
        // All shapes of a piece share their colours, so they are made together.
        const batches = kind === 'pixel' || kind === 'live' ? [tasks] : tasks.map((t) => [t])
        for (const batch of batches)
          try {
            const versions = await makeTask(one, read(one), batch, context)
            made += versions.length
            for (const v of versions)
              for (const file of [v.url, v.video].filter(Boolean)) bytes += fs.statSync(file).size
          } catch (err) {
            if (err instanceof FatalError) throw err
            failed.push(`${one.id} ${kind} ${batch.map((t) => t.aspect).join(' ')}`)
            console.error(`  failed: ${err.message}`)
          }
      }
  } finally {
    unlock()
  }
  console.log(
    `\nMade ${made} versions, ${(bytes / 1024 / 1024).toFixed(0)} MB in ${path.basename(LOCAL_STORE_DIR)}/`,
  )
  if (failed.length) {
    console.log(`Failed: ${failed.join(', ')}`)
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(`\nVariations failed: ${err.message}`)
  process.exitCode = 1
})