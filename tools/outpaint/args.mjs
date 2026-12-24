import { TARGETS } from './plan.mjs'

export const HELP = `MFrame Outpaint Pipeline

Makes a wide and a tall version of every wallpaper. The whole original stays in both,
unchanged; the image model only adds what is missing around it.

  --registry <name|path>   store/<name>.json, else public/store/<name>.json, or a JSON path
                           (default: curated)
  --bulk                   Every registry in store/. NSFW and live wallpapers are left alone
  --nsfw                   Also process NSFW items (skipped by default)
  --id <id>[,<id>]         Only these wallpapers
  --overwrite              Make versions again even if they are up to date
  --only <shape>           With --overwrite: redo only the landscape or the portrait version
  --download-only          Only save the originals
  --dry-run                Show what would be made; changes nothing
  --landscape-size <WxH>   (default: 1920x1080)
  --portrait-size <WxH>    (default: 1080x2400)
  --attempts <n>           Tries per picture (default: 3)
  --seed <n>               Start number of the tries (default: 42). Use another one with
                           --overwrite to get a different picture
  --timeout-ms <n>         Longest wait per try (default: 600000)
  --api-base <url>         (default: http://127.0.0.1:8081/v1)
`

function parseSize(text, option) {
  const [, w, h] = /^(\d+)x(\d+)$/.exec(text) ?? []
  const size = { width: Number(w), height: Number(h) }
  if (!w || Math.min(size.width, size.height) < 256 || Math.max(size.width, size.height) > 4096)
    throw new Error(`${option} needs a size such as 1920x1080, with sides from 256 to 4096.`)
  return size
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    registry: 'curated',
    ids: /** @type {string[]} */ ([]),
    bulk: false,
    overwrite: false,
    nsfw: false,
    only: /** @type {string | undefined} */ (undefined),
    dryRun: false,
    downloadOnly: false,
    help: false,
    attempts: 3,
    seed: 42,
    timeoutMs: Number(env.OUTPAINT_TIMEOUT_MS) || 600_000,
    apiBase: env.OUTPAINT_API_BASE || 'http://127.0.0.1:8081/v1',
    apiKey: env.RUNE_API_KEY || '',
    targets: {
      landscape: env.OUTPAINT_LANDSCAPE_SIZE
        ? parseSize(env.OUTPAINT_LANDSCAPE_SIZE, 'OUTPAINT_LANDSCAPE_SIZE')
        : TARGETS.landscape,
      portrait: env.OUTPAINT_PORTRAIT_SIZE
        ? parseSize(env.OUTPAINT_PORTRAIT_SIZE, 'OUTPAINT_PORTRAIT_SIZE')
        : TARGETS.portrait,
    },
  }
  const args = [...argv]
  let registryGiven = false
  while (args.length) {
    const option = args.shift()
    const value = () => {
      const next = args.shift()
      if (next === undefined || next.startsWith('--')) throw new Error(`${option} needs a value.`)
      return next
    }
    const number = () => {
      const n = Number(value())
      if (!Number.isInteger(n) || n < 1) throw new Error(`${option} needs a whole number above 0.`)
      return n
    }
    if (option === '--registry') {
      opts.registry = value()
      registryGiven = true
    } else if (option === '--id') opts.ids.push(...value().split(',').filter(Boolean))
    else if (option === '--bulk') opts.bulk = true
    else if (option === '--overwrite') opts.overwrite = true
    else if (option === '--nsfw') opts.nsfw = true
    else if (option === '--only') opts.only = value()
    else if (option === '--dry-run') opts.dryRun = true
    else if (option === '--download-only') opts.downloadOnly = true
    else if (option === '--landscape-size') opts.targets.landscape = parseSize(value(), option)
    else if (option === '--portrait-size') opts.targets.portrait = parseSize(value(), option)
    else if (option === '--attempts') opts.attempts = number()
    else if (option === '--seed') opts.seed = number()
    else if (option === '--timeout-ms') opts.timeoutMs = number()
    else if (option === '--api-base') opts.apiBase = value()
    else if (option === '--help' || option === '-h') opts.help = true
    // A mistyped option must not start a long run that does something else.
    else throw new Error(`Unknown option: ${option}. See --help.`)
  }
  if (opts.only && !(opts.only in opts.targets))
    throw new Error('--only must be landscape or portrait.')
  if (opts.bulk && registryGiven) throw new Error('Use either --bulk or --registry.')
  if (opts.targets.landscape.width <= opts.targets.landscape.height)
    throw new Error('The landscape size must be wider than it is tall.')
  if (opts.targets.portrait.height <= opts.targets.portrait.width)
    throw new Error('The portrait size must be taller than it is wide.')
  opts.apiBase = opts.apiBase.replace(/\/+$/, '')
  return opts
}