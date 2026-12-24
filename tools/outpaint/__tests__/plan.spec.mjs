// @vitest-environment node
import { describe, expect, it } from 'vite-plus/test'
import { parseArgs } from '../args.mjs'
import { buildPrompt, planLayout, sceneFor, TARGETS } from '../plan.mjs'

describe('planLayout', () => {
  it.each([
    ['3:2 photo', 3840, 2560],
    ['2:3 photo', 2560, 3840],
    ['square', 2000, 2000],
    ['panorama', 4000, 1500],
    ['very tall', 900, 3000],
    ['smaller than the screen', 300, 200],
  ])('keeps the whole %s, evenly scaled, inside both screens', (_, width, height) => {
    for (const target of Object.values(TARGETS)) {
      const { box, canvas } = planLayout({ width, height }, target)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(target.width)
      expect(box.y + box.height).toBeLessThanOrEqual(target.height)
      expect(
        Math.abs(box.width / width - box.height / height) * Math.max(width, height),
      ).toBeLessThan(3)
      expect([canvas.width % 16, canvas.height % 16]).toEqual([0, 0])
    }
  })

  it('needs no model when the original already has the shape of the screen', () => {
    expect(planLayout({ width: 3840, height: 2160 }, TARGETS.landscape).fits).toBe(true)
    expect(planLayout({ width: 1280, height: 720 }, TARGETS.landscape).fits).toBe(true)
    expect(planLayout({ width: 3840, height: 2560 }, TARGETS.landscape).fits).toBe(false)
  })

  it('keeps the original clear of the edges that a shorter 9:16 phone trims', () => {
    const { box } = planLayout({ width: 2560, height: 3840 }, TARGETS.portrait)
    expect(box.y).toBeGreaterThanOrEqual((2400 - 1920) / 2)
  })

  it('refuses a strip that would leave almost everything invented', () => {
    expect(() => planLayout({ width: 8000, height: 800 }, TARGETS.portrait)).toThrow(/under 10%/)
  })
})

describe('bars and prompt', () => {
  it('names the right sides and uses the item’s own wording, not its title', () => {
    const plan = planLayout({ width: 3000, height: 2000 }, TARGETS.portrait)
    const item = { title: 'Crimson Rain', scene: { portrait: 'the misty sky rises far above' } }
    expect(sceneFor(item, 'landscape')).toBe('')
    expect(sceneFor({ scene: ' one text ' }, 'landscape')).toBe('one text')
    const prompt = buildPrompt(plan, { name: 'white' }, sceneFor(item, 'portrait'))
    expect(prompt).toContain('white bars at the top and bottom')
    expect(prompt).toContain('one continuous image: the misty sky rises far above.')
    expect(prompt).not.toContain('Crimson')
  })
})

describe('parseArgs', () => {
  it('reads ids, sizes and flags', () => {
    const opts = parseArgs(
      ['--bulk', '--id', 'a,b', '--id', 'c', '--portrait-size', '1080x1920'],
      {},
    )
    expect(opts.ids).toEqual(['a', 'b', 'c'])
    expect(opts.targets.portrait).toEqual({ width: 1080, height: 1920 })
  })

  it.each([
    [['--overwite']],
    [['--id']],
    [['--id', '--bulk']],
    [['--model', 'other']],
    [['--landscape-size', '1080x1920']],
    [['--portrait-size', 'big']],
    [['--attempts', '0']],
    [['--only', 'square']],
    [['--bulk', '--registry', 'curated']],
  ])('refuses %j instead of guessing', (argv) => {
    expect(() => parseArgs(argv, {})).toThrow(/needs a|Unknown option|either|must be/)
  })
})