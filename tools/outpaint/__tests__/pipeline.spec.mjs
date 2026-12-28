// @vitest-environment node
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  FatalError,
  cutoutModel,
  paintCanvas,
  paintModel,
  requireModel,
} from '../../lib/image-server.mjs'
import { processRegistry, validateRegistry } from '../pipeline.mjs'
import { decodeImage, encodePng } from '../../lib/raster.mjs'
import { loadPicture } from '../../lib/source.mjs'
import { createBackup, lockStore, readJson, writeJson } from '../../lib/files.mjs'
import { fakeModel, hasFfmpeg, scene, tempDir } from './helpers.mjs'

const quiet = () => {}
let dir
let server

beforeEach(() => {
  dir = tempDir()
})
afterEach(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  server = undefined
  fs.rmSync(dir, { recursive: true, force: true })
})

async function serve(handler) {
  server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

function setUp(items, name = 'demo') {
  const assetDir = path.join(dir, name)
  fs.mkdirSync(assetDir, { recursive: true })
  const file = path.join(dir, `${name}-local.json`)
  writeJson(file, { name: 'Demo', items })
  return { name, file, outFile: file, assetDir }
}

const options = (more = {}) => ({
  ids: [],
  attempts: 2,
  waitMs: 1,
  targets: { landscape: { width: 640, height: 360 }, portrait: { width: 270, height: 600 } },
  paint: vi.fn(async (job) => fakeModel(job)),
  ...more,
})

const run = (registry, opts) => processRegistry(registry, opts, createBackup(dir), quiet)
const backups = () => {
  const place = path.join(dir, '_backups')
  return fs.existsSync(place) ? fs.readdirSync(place).map((f) => path.join('_backups', f)) : []
}

// Each case starts ffmpeg many times, which is slow while the model is running.
describe.skipIf(!hasFfmpeg)('processRegistry', { timeout: 30_000 }, () => {
  let registry
  beforeEach(() => {
    registry = setUp([
      {
        id: 'photo',
        title: 'Photo',
        url: 'photo.png',
        variants: { portrait: 'old.png' },
        focus: { x: 0.2 },
        framing: 'crop',
        custom: 1,
      },
    ])
    fs.writeFileSync(path.join(registry.assetDir, 'photo.png'), encodePng(scene(480, 320)))
    fs.writeFileSync(path.join(registry.assetDir, 'old.png'), 'old')
  })
  const entry = () => readJson(registry.file).items[0]

  it('makes both shapes, keeps the original and backs up what it replaces', async () => {
    const opts = options()
    expect(await run(registry, opts)).toMatchObject({ made: 2, failed: [] })
    const { variants, url, orientation, custom, ...rest } = entry()
    expect(path.basename(url)).toBe('photo.png')
    expect({ orientation, custom }).toEqual({ orientation: 'universal', custom: 1 })
    expect(rest).not.toHaveProperty('focus')
    expect(rest).not.toHaveProperty('framing')
    expect(decodeImage(fs.readFileSync(variants.landscape))).toMatchObject({
      width: 640,
      height: 360,
    })
    expect(decodeImage(fs.readFileSync(variants.portrait))).toMatchObject({
      width: 270,
      height: 600,
    })
    const [backup] = backups()
    expect(fs.readdirSync(path.join(dir, backup)).toSorted()).toEqual(['demo', 'demo-local.json'])
    expect(fs.readdirSync(path.join(dir, backup, 'demo'))).toEqual(['old.png'])
    expect(fs.readdirSync(registry.assetDir).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('makes nothing twice, and carries on after an interruption', async () => {
    const stopped = options()
    stopped.paint.mockImplementationOnce(async (job) => fakeModel(job))
    stopped.paint.mockImplementation(async () => {
      throw new FatalError('stopped')
    })
    await expect(run(registry, stopped)).rejects.toThrow('stopped')
    expect(entry().variants).toEqual({ portrait: 'old.png' })

    const again = options()
    expect(await run(registry, again)).toMatchObject({ made: 1 })
    expect(await run(registry, again)).toMatchObject({ made: 0, ready: 1 })
    expect(again.paint).toHaveBeenCalledTimes(1)
  })

  it('makes it again when the original changes or on request', async () => {
    const opts = options()
    await run(registry, opts)
    fs.writeFileSync(path.join(registry.assetDir, 'photo.png'), encodePng(scene(500, 320)))
    expect(await run(registry, opts)).toMatchObject({ made: 2 })
    expect(await run(registry, { ...opts, overwrite: true })).toMatchObject({ made: 2 })
    expect(await run(registry, { ...opts, overwrite: true, only: 'portrait' })).toMatchObject({
      made: 1,
    })
  })

  it('tries again after a bad picture', async () => {
    const opts = options()
    opts.paint.mockImplementationOnce(async (job) => fakeModel(job, { grey: true }))
    expect(await run(registry, opts)).toMatchObject({ made: 2, failed: [] })
    expect(opts.paint).toHaveBeenCalledTimes(3)
    const [first, second] = opts.paint.mock.calls.map(([job]) => job)
    expect(second.seed).not.toBe(first.seed)
    expect(second.prompt).toContain('black bars')
  })

  it.each([
    ['grey', async (job) => fakeModel(job, { grey: true })],
    ['unfilled', async (job) => fakeModel(job, { fill: false })],
    ['wrongly sized', async () => encodePng(scene(300, 300))],
    ['corrupt', async () => Buffer.from('not a picture at all')],
    ['timed out', async () => Promise.reject(new Error('The operation timed out'))],
  ])('keeps the old version when every try is %s', async (_, paint) => {
    const before = fs.readFileSync(registry.file, 'utf8')
    expect(await run(registry, options({ paint }))).toMatchObject({ made: 0, failed: ['photo'] })
    expect(fs.readFileSync(registry.file, 'utf8')).toBe(before)
    expect(fs.existsSync(path.join(registry.assetDir, 'old.png'))).toBe(true)
    expect(backups()).toEqual([])
  })

  it('uses the original itself where it already fits the screen', async () => {
    fs.writeFileSync(path.join(registry.assetDir, 'photo.png'), encodePng(scene(1280, 720)))
    const opts = options()
    expect(await run(registry, opts)).toMatchObject({ made: 1 })
    expect(path.basename(entry().variants.landscape)).toBe('photo.png')
    expect(fs.existsSync(path.join(registry.assetDir, 'photo.png'))).toBe(true)
  })

  it('changes nothing in a dry run', async () => {
    const before = fs.readFileSync(registry.file, 'utf8')
    const opts = options({ dryRun: true })
    expect(await run(registry, opts)).toMatchObject({ made: 2 })
    expect(opts.paint).not.toHaveBeenCalled()
    expect(fs.readFileSync(registry.file, 'utf8')).toBe(before)
    expect(fs.readdirSync(registry.assetDir).toSorted()).toEqual(['old.png', 'photo.png'])
  })

  it('adds both shapes to a wallpaper of a collection and keeps its other versions', async () => {
    const own = { motion: 'static', style: 'real', aspect: '3:2', width: 480, height: 320 }
    const pixel = { ...own, style: 'pixel', url: 'p.png' }
    const first = { ...own, url: 'photo.png', origin: 'original' }
    writeJson(registry.file, {
      version: '2',
      items: [{ id: 'photo', title: 'Photo', author: 'A', variations: [first, pixel] }],
    })
    expect(await run(registry, options())).toMatchObject({ made: 2, failed: [] })
    const saved = entry()
    expect(Object.keys(saved)).toEqual(['id', 'title', 'author', 'variations'])
    expect(saved.variations.map((v) => `${v.style} ${v.aspect} ${v.origin}`)).toEqual([
      'pixel 3:2 undefined',
      'real 3:2 original',
      'real 16:9 outpaint',
      'real 9:20 outpaint',
    ])
    const folder = path.join(registry.assetDir, 'photo')
    expect(saved.variations[2].url).toBe(path.join(folder, 'static-real-16x9.png'))
    expect(saved.variations[3].url).toBe(path.join(folder, 'static-real-9x20.png'))
    const state = readJson(path.join(dir, '_work', 'outpaint', 'demo.json'))
    // Without its entry, a version counts as made by another tool.
    writeJson(path.join(dir, '_work', 'outpaint', 'demo.json'), {})
    expect(await run(registry, options())).toMatchObject({ made: 0, ready: 1 })
    writeJson(path.join(dir, '_work', 'outpaint', 'demo.json'), state)
    expect(Object.keys(state)).toEqual(['photo/static-real-16x9.png', 'photo/static-real-9x20.png'])
    expect(await run(registry, options())).toMatchObject({ made: 0, ready: 1 })
  })

  it('never sends NSFW or live wallpapers to the model', async () => {
    const items = [
      { id: 'a', url: 'photo.png', category: 'NSFW' },
      { id: 'b', url: 'photo.png', tags: ['Nude'] },
      { id: 'c', url: 'photo.png', video: 'loop.mp4' },
    ]
    const opts = options()
    expect(await run(setUp(items), opts)).toMatchObject({ skipped: 3, made: 0 })
    expect(await run(setUp([{ id: 'd', url: 'photo.png' }], 'nsfw'), opts)).toMatchObject({
      skipped: 1,
    })
    expect(opts.paint).not.toHaveBeenCalled()
  })

  it('adds new items of a shared registry to the local copy and leaves the shared one alone', async () => {
    const shared = path.join(dir, 'shared.json')
    const photo = path.join(registry.assetDir, 'photo.png')
    writeJson(shared, {
      name: 'Shared',
      items: [
        { id: 'photo', url: 'gone.png' },
        { id: 'new', url: photo },
      ],
    })
    const before = fs.readFileSync(shared, 'utf8')
    expect(await run({ ...registry, file: shared }, options())).toMatchObject({
      made: 4,
      failed: [],
    })
    expect(readJson(registry.outFile).items.map((i) => i.id)).toEqual(['photo', 'new'])
    expect(fs.readFileSync(shared, 'utf8')).toBe(before)
  })
})

describe('registries and files', () => {
  it('refuses broken registries and ids that are not safe file names', () => {
    expect(() => validateRegistry({}, 'x.json')).toThrow(/items/)
    expect(() => validateRegistry({ items: [{ id: '../up' }] }, 'x')).toThrow(/Bad item id/)
    expect(() => validateRegistry({ items: [{ id: 'a' }, { id: 'a' }] }, 'x')).toThrow(
      /share the id/,
    )
    fs.writeFileSync(path.join(dir, 'bad.json'), '{')
    expect(() => readJson(path.join(dir, 'bad.json'))).toThrow(/not valid JSON/)
  })

  it('allows one run at a time and takes over the lock of a crashed one', () => {
    const lock = path.join(dir, '.tools.lock')
    fs.writeFileSync(lock, String(process.ppid))
    expect(() => lockStore(dir)).toThrow(/Another tool is working/)
    fs.writeFileSync(lock, '999999999')
    lockStore(dir)()
    expect(fs.existsSync(lock)).toBe(false)
  })

  it('refuses web pages, missing files and downloads that are too large', async () => {
    const base = await serve((req, res) => {
      if (req.url === '/page') return res.end('<!DOCTYPE html><html><body>Not here</body></html>')
      if (req.url === '/gone') return res.writeHead(404).end()
      const chunk = Buffer.alloc(8 * 1024 * 1024)
      const more = (err) => !err && !res.destroyed && res.write(chunk, more)
      return more()
    })
    await expect(loadPicture(`${base}/page`, dir)).rejects.toThrow(/not a PNG/)
    await expect(loadPicture(`${base}/gone`, dir)).rejects.toThrow(/404/)
    await expect(loadPicture(`${base}/huge`, dir)).rejects.toThrow(/over 50 MB/)
    await expect(loadPicture('missing.png', dir)).rejects.toThrow(/ENOENT/)
    await expect(loadPicture('', dir)).rejects.toThrow(/no url/)
  })
})

describe('image server', () => {
  const job = { png: Buffer.from('x'), prompt: 'p', size: '64x64', seed: 7 }
  const send = (res, status, body) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))

  it('asks for the model that is set and returns its picture', async () => {
    let body = ''
    const apiBase = await serve((req, res) => {
      req.on('data', (part) => (body += part))
      req.on('end', () =>
        send(res, 200, { data: [{ b64_json: Buffer.from('img').toString('base64') }] }),
      )
    })
    const bytes = await paintCanvas({ apiBase, apiKey: 'k', timeoutMs: 5000 }, job)
    expect(bytes.toString()).toBe('img')
    expect(body).toContain('test-paint-model')
  })

  it('says which setting is missing instead of taking another model', () => {
    vi.stubEnv('OUTPAINT_MODEL', '')
    vi.stubEnv('CUTOUT_MODEL', undefined)
    expect(paintModel).toThrow(/OUTPAINT_MODEL/)
    expect(cutoutModel).toThrow(/CUTOUT_MODEL/)
    vi.unstubAllEnvs()
  })

  it('tells errors worth another try from those that are not', async () => {
    let status = 503
    const apiBase = await serve((req, res) => send(res, status, { error: 'no' }))
    const call = () => paintCanvas({ apiBase, timeoutMs: 5000, waitMs: 1 }, job).catch((err) => err)
    expect((await call()).message).toMatch(/503/)
    status = 400
    expect(await call()).toMatchObject({ refused: true })
    status = 403
    expect(await call()).toBeInstanceOf(FatalError)
    status = 200
    expect((await call()).message).toMatch(/no picture/)
  })

  it('gives up waiting after the time limit', async () => {
    const apiBase = await serve(() => {})
    await expect(paintCanvas({ apiBase, timeoutMs: 50 }, job)).rejects.toThrow(/time/i)
  })

  it('stops early without the model, without leaking the key', async () => {
    let status = 200
    const apiBase = await serve((req, res) => send(res, status, { data: [{ id: 'other' }] }))
    await expect(requireModel({ apiBase, apiKey: 'secret-key' })).rejects.toThrow(/does not offer/)
    status = 401
    const err = await requireModel({ apiBase, apiKey: 'secret-key' }).catch((e) => e)
    expect(err.message).toMatch(/refused the key/)
    expect(err.message).not.toContain('secret-key')
  })
})