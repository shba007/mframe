// @vitest-environment node
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test'
import { listCollections, saveVariations } from '../../lib/collections.mjs'
import { readJson, writeJson } from '../../lib/files.mjs'
import { compareOriginal, cropImage, planTrim } from '../../lib/trim.mjs'
import { scene, tempDir } from '../../outpaint/__tests__/helpers.mjs'
import { planLayout } from '../../outpaint/plan.mjs'
import { listTasks } from '../tasks.mjs'

const version = (motion, style, aspect, width, height, origin) => ({
  motion,
  style,
  aspect,
  width,
  height,
  url: `${style}.jpg`,
  origin,
})

describe('cutting in-between shapes', () => {
  const wide = { width: 3840, height: 2560 }
  const tall = { width: 1080, height: 2400 }

  it('keeps the whole original in every shape it offers', () => {
    for (const canvas of [{ width: 1920, height: 1080 }, tall, { width: 1600, height: 1200 }])
      for (const aspect of ['16:10', '4:3', '1:1', '3:4', '2:3', '9:16']) {
        const cut = planTrim(wide, canvas, aspect)
        if (!cut) continue
        const { box } = planLayout(wide, canvas)
        expect([cut.box.width, cut.box.height]).toEqual([box.width, box.height])
        expect(Math.min(cut.box.x, cut.box.y)).toBeGreaterThanOrEqual(0)
        expect(cut.box.x + cut.box.width).toBeLessThanOrEqual(cut.width)
        expect(cut.box.y + cut.box.height).toBeLessThanOrEqual(cut.height)
      }
    expect(planTrim(wide, tall, '1:1')).toMatchObject({ width: 1080, height: 1080 })
  })

  it('refuses a shape that would cut into the original', () => {
    expect(planTrim(wide, { width: 1920, height: 1080 }, '1:1')).toBe(null)
    expect(planTrim(wide, tall, '16:9')).toBe(null)
  })

  it('notices an original that is not where it should be', () => {
    const picture = scene(300, 200)
    const box = { x: 0, y: 0, width: 200, height: 200 }
    const original = cropImage(picture, box)
    expect(compareOriginal(picture, original, box)).toBe(0)
    expect(compareOriginal(picture, original, { ...box, x: 40 })).toBeGreaterThan(3)
  })
})

describe('finding what is missing', () => {
  const photo = {
    id: 'a',
    title: 'A',
    variations: [
      version('static', 'real', '3:2', 3840, 2560, 'original'),
      version('static', 'real', '16:9', 1920, 1080, 'outpaint'),
      version('static', 'real', '9:20', 1080, 2400, 'outpaint'),
    ],
  }
  const shapes = (tasks, kind) => tasks.filter((t) => t.kind === kind).map((t) => t.aspect)

  it('paints as little as possible, cuts the rest and never invents movement', () => {
    const { tasks, never } = listTasks(photo)
    expect(shapes(tasks, 'outpaint')).toEqual(['21:9', '4:3'])
    expect(shapes(tasks, 'trim')).toEqual(['16:10', '1:1', '3:4', '2:3', '9:16'])
    expect(shapes(tasks, 'pixel')).toHaveLength(10)
    expect(never.join()).toContain('no clip')
  })

  it('has nothing left to do once everything is there', () => {
    const done = structuredClone(photo)
    for (const { kind, aspect } of listTasks(photo).tasks)
      done.variations.push(
        version(
          kind === 'live' ? 'live' : 'static',
          kind === 'pixel' || kind === 'live' ? 'pixel' : 'real',
          aspect,
          100,
          100,
          kind,
        ),
      )
    expect(listTasks(done).tasks).toEqual([])
  })

  it('sets pixel art in motion only when it has a recipe', () => {
    const live = version('live', 'real', '16:9', 1920, 1080, 'original')
    const poster = version('static', 'real', '16:9', 1920, 1080, 'poster')
    const item = (id) => ({ id, title: 'B', variations: [live, poster] })
    const none = listTasks(item('b'))
    expect(shapes(none.tasks, 'live')).toEqual([])
    expect(none.never.join()).toContain('needs a recipe')
    const { tasks } = listTasks(item('live-forest-waterfall'))
    expect(shapes(tasks, 'live')).toEqual(shapes(tasks, 'pixel'))
    expect(shapes(tasks, 'live')).toContain('16:9')
  })

  it('leaves drawn scenes and NSFW alone', () => {
    const drawn = [version('live', 'pixel', '16:9', 1920, 1080, 'pixel')]
    expect(listTasks({ id: 'c', title: 'C', variations: drawn }).tasks).toEqual([])
    expect(listTasks({ ...photo, tags: ['NSFW'] })).toEqual({ tasks: [], never: ['NSFW'] })
  })
})

describe('collection files', () => {
  let dir
  beforeEach(() => {
    dir = tempDir()
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('lists only collections of the second format, and never NSFW', () => {
    writeJson(path.join(dir, 'nature-local.json'), { version: '2', items: [] })
    writeJson(path.join(dir, 'old-local.json'), { version: '1.0.0', items: [] })
    writeJson(path.join(dir, 'nsfw-local.json'), { version: '2', items: [] })
    expect(listCollections(undefined, dir).map((c) => c.name)).toEqual(['nature'])
    expect(() => listCollections('nsfw', dir)).toThrow('NSFW')
    expect(() => listCollections('old', dir)).toThrow('no collection')
  })

  it('replaces a version of the same kind and keeps edits made meanwhile', () => {
    const file = path.join(dir, 'nature-local.json')
    const one = version('static', 'real', '1:1', 100, 100, 'trim')
    writeJson(file, { version: '2', items: [{ id: 'a', title: 'Edited', variations: [one] }] })
    saveVariations(file, 'a', [
      { ...one, url: 'new.jpg' },
      { ...one, style: 'pixel' },
    ])
    const [item] = readJson(file).items
    expect(item.title).toBe('Edited')
    expect(item.variations.map((v) => `${v.style} ${v.url}`)).toEqual([
      'real new.jpg',
      'pixel real.jpg',
    ])
    expect(() => saveVariations(file, 'b', [one])).toThrow('no item')
  })
})