import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { tempDir } from '../../outpaint/__tests__/helpers.mjs'
import { publish } from '../../pixel/convert.mjs'
import { requireSpace, writeAtomic } from '../files.mjs'
import { FatalError, cutOut, paintScene, requireModel, serverFrom } from '../image-server.mjs'
import { runJobs } from '../run.mjs'

const quiet = { log() {}, error() {} }
let dir
beforeEach(() => {
  // Folders with spaces and accents are common on Windows.
  dir = path.join(tempDir(), 'my störe')
  fs.mkdirSync(dir)
})
afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }))

describe('running jobs', () => {
  it('goes on after a bad picture, but not without the server', async () => {
    const done = []
    const job = (name, err) => [
      name,
      async () => {
        if (err) throw err
        done.push(name)
      },
    ]
    const options = { store: dir, megabytes: 0, log: quiet }
    expect(await runJobs([job('a', new Error('bad')), job('b')], options)).toEqual(['a'])
    const gone = [job('c', new FatalError('gone')), job('d')]
    await expect(runJobs(gone, options)).rejects.toThrow('gone')
    expect(done).toEqual(['b'])
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('lets a draft run beside another tool, but not twice', async () => {
    const workDir = (name) => path.join(dir, name)
    const options = { store: dir, workDir, megabytes: 0, log: quiet, draft: true }
    writeAtomic(path.join(dir, '.tools.lock'), String(process.ppid))
    expect(await runJobs([['a', async () => {}]], options)).toEqual([])
    writeAtomic(path.join(dir, 'a', '.tools.lock'), String(process.ppid))
    expect(await runJobs([['a', async () => {}]], options)).toEqual(['a'])
  })

  it('stops before the disk is full', () => {
    expect(() => requireSpace(dir, 100, { bavail: 1000, bsize: 1024 })).toThrow(/only 1 MB/)
    expect(() => requireSpace(dir, 100, { bavail: 1e6, bsize: 1024 })).not.toThrow()
  })
})

describe('publishing', () => {
  const version = (folder, name) => ({
    motion: name.startsWith('live') ? 'live' : 'static',
    url: path.join(folder, `${name.replace('live', 'static')}.png`),
    ...(name.startsWith('live') && { video: path.join(folder, `${name}.mp4`) }),
  })

  it('keeps what it replaces, and touches nothing when a file is missing', () => {
    const [draft, folder] = [path.join(dir, 'draft'), path.join(dir, 'nature', 'a')]
    writeAtomic(path.join(folder, 'static.png'), 'old')
    writeAtomic(path.join(folder, 'other.png'), 'old shape')
    writeAtomic(path.join(draft, 'static.png'), 'new')
    const old = [version(folder, 'static'), version(folder, 'other')]
    const run = (versions) => publish(versions, folder, 'nature/a', old, {}, dir)
    expect(() => run([version(draft, 'static'), version(draft, 'lost')])).toThrow(/not made/)
    expect(fs.readFileSync(path.join(folder, 'static.png'), 'utf8')).toBe('old')
    const [saved] = run([version(draft, 'static')])
    expect(fs.readFileSync(saved.url, 'utf8')).toBe('new')
    expect(fs.readdirSync(folder)).toEqual(['static.png'])
    const [backup] = fs.readdirSync(path.join(dir, '_backups'))
    expect(fs.readdirSync(path.join(dir, '_backups', backup, 'nature', 'a'))).toEqual([
      'other.png',
      'static.png',
    ])
  })

  it('leaves the still where it is when only its loop is new', () => {
    const [draft, folder] = [path.join(dir, 'draft'), path.join(dir, 'nature', 'a')]
    writeAtomic(path.join(folder, 'static.png'), 'still')
    writeAtomic(path.join(draft, 'live.mp4'), 'loop')
    const url = path.join(folder, 'static.png')
    const loop = { motion: 'live', url, video: path.join(draft, 'live.mp4') }
    const [saved] = publish([loop], folder, 'nature/a', [], { '16:9': url }, dir)
    expect(saved).toMatchObject({ url, video: path.join(folder, 'live.mp4') })
    expect(fs.readFileSync(url, 'utf8')).toBe('still')
    expect(fs.existsSync(path.join(dir, '_backups'))).toBe(false)
  })
})

describe('asking the image server', () => {
  let server
  afterEach(() => server?.close())
  const serve = async (answer) => {
    let calls = 0
    server = http.createServer((req, res) => answer(res, ++calls))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const apiBase = `http://127.0.0.1:${server.address().port}`
    return { options: { apiBase, apiKey: '', timeoutMs: 2000, waitMs: 1 }, calls: () => calls }
  }
  const job = { prompt: 'x', size: '32x32', seed: 1 }
  const picture = JSON.stringify({ data: [{ b64_json: 'aGk=' }] })

  it('tries again when it is busy, but not when it refuses', async () => {
    const busy = await serve((res, n) => (n < 3 ? res.writeHead(503).end() : res.end(picture)))
    expect(String(await paintScene(busy.options, job))).toBe('hi')
    server.close()
    const no = await serve((res) => res.writeHead(400).end('bad box'))
    await expect(cutOut(no.options, { png: Buffer.from('a'), box: [0, 0, 1, 1] })).rejects.toThrow(
      'bad box',
    )
    expect(no.calls()).toBe(1)
    server.close()
    const key = await serve((res) => res.writeHead(401).end())
    await expect(paintScene(key.options, job)).rejects.toThrow(FatalError)
  })

  it('stops the run when nothing answers', async () => {
    const { options } = await serve((res) => res.end())
    await new Promise((resolve) => server.close(resolve))
    await expect(paintScene(options, job)).rejects.toThrow(FatalError)
  })

  it('refuses a time limit that makes no sense', () => {
    expect(() => serverFrom({ 'api-base': 'http://a/', 'timeout-ms': 'x' }, {})).toThrow('timeout')
    expect(serverFrom({ 'api-base': 'http://a/', 'timeout-ms': '5000' }, {}).apiBase).toBe(
      'http://a',
    )
  })

  it('takes the address from the settings, and only misses it when something is sent', async () => {
    const env = { OUTPAINT_API_BASE: 'http://set:1/v1/' }
    const time = { 'timeout-ms': '5000' }
    expect(serverFrom(time, env).apiBase).toBe('http://set:1/v1')
    expect(serverFrom({ ...time, 'api-base': 'http://given/v1' }, env).apiBase).toBe(
      'http://given/v1',
    )
    const none = serverFrom(time, {})
    await expect(requireModel(none)).rejects.toThrow(/OUTPAINT_API_BASE/)
    await expect(paintScene(none, { prompt: 'p', size: '64x64', seed: 1 })).rejects.toThrow(
      /OUTPAINT_API_BASE/,
    )
  })
})