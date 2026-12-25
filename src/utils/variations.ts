/**
 * One wallpaper, many versions. Everything that shows or applies a wallpaper asks `pick` which
 * version that is, so the gallery, the preview, the slideshow and the devices always agree.
 * `src-tauri/src/models.rs` picks the shape by the same rule on devices that receive one.
 */
import { useWindowSize } from '@vueuse/core'
import { computed } from 'vue'
import { ASPECTS, nearestAspect, parseAspect, shapeDistance } from '@/utils/aspects'
import type {
  Motion,
  Variation,
  VariationChoice,
  WallpaperItem,
  WallpaperRegistry,
} from '@/types/app'

/** Best first. A style that is not listed here works too, after these and under its own name. */
const STYLES: Record<string, string> = { real: 'Real', pixel: 'Pixel art' }
const MOTIONS: Motion[] = ['live', 'static']

export const WIDE = 16 / 9
export const TALL = 9 / 20

export function styleLabel(style: string): string {
  return STYLES[style] ?? style.charAt(0).toUpperCase() + style.slice(1).replace(/-/g, ' ')
}

/** The real shape of a version, else the one it is listed under. */
export function variationRatio(v: Pick<Variation, 'aspect' | 'width' | 'height'>): number {
  return v.width && v.height ? v.width / v.height : parseAspect(v.aspect) || 1
}

const filled = (value?: string | null) => value?.trim() || ''

/** The versions that an item of the first registry format describes. */
function fromFirstFormat(item: WallpaperItem): Variation[] {
  const style = item.tags?.includes('Pixel Art') ? 'pixel' : 'real'
  const [wide, tall] = [filled(item.variants?.landscape), filled(item.variants?.portrait)]
  const made: Variation[] = []
  const add = (motion: Motion, aspect: string, size: number[], url: string, video?: string) => {
    const [width = 0, height = 0] = size
    made.push({ motion, style, aspect, width, height, url, ...(video ? { video } : {}) })
  }
  const own =
    /(\d+)\s*[×x]\s*(\d+)/
      .exec(item.dimensions ?? '')
      ?.slice(1, 3)
      .map(Number) ?? []
  const ownAspect =
    own[0] && own[1]
      ? nearestAspect(own[0], own[1])
      : item.orientation === 'landscape'
        ? '16:9'
        : item.orientation === 'portrait'
          ? '9:16'
          : '1:1'
  const video = filled(item.video)
  if (video) {
    add('live', '16:9', [], wide || item.url, video)
    if (filled(item.portraitVideo))
      add('live', '9:20', [], tall || item.url, filled(item.portraitVideo))
  }
  if (wide) add('static', '16:9', [], wide)
  if (tall) add('static', '9:20', [], tall)
  // An item with only one of the two still has its own picture for the other screens.
  if (!wide || !tall) add('static', ownAspect, own, item.url)
  return made
}

export function variationsOf(item: WallpaperItem): Variation[] {
  return item.variations?.length ? item.variations : fromFirstFormat(item)
}

/** Fills in what the second format leaves to the collection, and drops unusable entries. */
export function normalizeRegistry(registry: WallpaperRegistry): WallpaperRegistry {
  const items = registry.items.flatMap((raw) => {
    const variations = raw.variations?.filter(
      (v) => filled(v.url) && (v.motion === 'static' || (v.motion === 'live' && filled(v.video))),
    )
    const item: WallpaperItem = {
      ...raw,
      category: raw.category || registry.name,
      author: raw.author || 'Unknown',
      resolution: raw.resolution || '',
      url: filled(raw.url),
      variations,
    }
    if (!item.url && !variations?.length) return []
    item.url ||= pick(item, WIDE).url
    return [item]
  })
  return { ...registry, items }
}

function closest(list: Variation[], ratio: number): Variation {
  return list.reduce((best, next) =>
    shapeDistance(variationRatio(next), ratio) < shapeDistance(variationRatio(best), ratio) - 1e-6
      ? next
      : best,
  )
}

/** Keeps the entries that have `wanted`, or all of them when none has. */
function prefer(list: Variation[], key: 'motion' | 'style' | 'aspect', wanted?: string | null) {
  const matching = wanted ? list.filter((v) => v[key] === wanted) : []
  return matching.length ? matching : list
}

/** Every shape of the chosen motion and style: live before still, real before other styles. */
function family(item: WallpaperItem, choice: VariationChoice = {}): Variation[] {
  const all = variationsOf(item)
  // The first of these that the item has.
  const first = (
    list: Variation[],
    key: 'motion' | 'style',
    wanted: (string | undefined | null)[],
  ) => wanted.find((value) => value && list.some((v) => v[key] === value))
  const motions = [choice.motion, item.default?.motion, ...MOTIONS]
  const list = prefer(all, 'motion', first(all, 'motion', motions))
  const styles = [choice.style, item.default?.style, ...Object.keys(STYLES)]
  const style = first(list, 'style', styles) ?? list[0]?.style
  return prefer(list, 'style', style)
}

/** The version to show on a screen of this shape. `choice` is what the user asked for. */
export function pick(item: WallpaperItem, ratio: number, choice: VariationChoice = {}): Variation {
  const list = family(item, choice)
  return closest(prefer(list, 'aspect', choice.aspect), ratio)
}

/** What the picked version is called, for the controls. */
export interface Option {
  value: string
  label: string
  /** The item has it at all. */
  exists: boolean
  /** Choosing it also has to change something else. */
  moves: boolean
}

export function options(
  item: WallpaperItem,
  ratio: number,
  choice: VariationChoice,
): Record<'motion' | 'style' | 'aspect', Option[]> {
  const all = variationsOf(item)
  const now = pick(item, ratio, choice)
  const styles = new Set([...Object.keys(STYLES), ...all.map((v) => v.style)])
  const make = (key: 'motion' | 'style' | 'aspect', value: string, label: string): Option => {
    const having = all.filter((v) => v[key] === value)
    const others = (['motion', 'style'] as const).filter((k) => k !== key)
    return {
      value,
      label,
      exists: having.length > 0,
      moves: !having.some((v) => others.every((k) => v[k] === now[k])),
    }
  }
  return {
    motion: MOTIONS.map((m) => make('motion', m, m === 'live' ? 'Live' : 'Static')),
    style: [...styles].map((s) => make('style', s, styleLabel(s))),
    aspect: ASPECTS.map((a) => make('aspect', a, a)),
  }
}

/**
 * The choice after picking `value`. That one always holds; the others stay where they can and
 * else move to the nearest version there is. An empty aspect follows the screen.
 */
export function change(
  item: WallpaperItem,
  ratio: number,
  choice: VariationChoice,
  key: 'motion' | 'style' | 'aspect',
  value: string,
): VariationChoice {
  const now = pick(item, ratio, choice)
  const aspect = key === 'aspect' ? value : (choice.aspect ?? '')
  const matching = variationsOf(item).filter((v) => !value || v[key] === value)
  if (!matching.length) return choice
  const wanted = parseAspect(aspect) || ratio
  const cost = (v: Variation) =>
    (v.motion === now.motion ? 0 : 200) +
    (v.style === now.style ? 0 : 100) +
    shapeDistance(variationRatio(v), wanted)
  const next = matching.reduce((best, v) => (cost(v) < cost(best) ? v : best))
  return { motion: next.motion, style: next.style, aspect: aspect ? next.aspect : null }
}

/**
 * The item as devices get it: only the chosen motion and style, each device takes the shape
 * for its own screen. With a fixed shape there is just that one. Versions of the app that do
 * not know `variations` use the older fields, which hold the best wide and tall one.
 */
export function forDevices(item: WallpaperItem, choice: VariationChoice = {}): WallpaperItem {
  const list = family(item, choice)
  const fixed = choice.aspect ? list.filter((v) => v.aspect === choice.aspect) : []
  const sent = fixed.length ? fixed : list
  const [wide, tall] = [closest(sent, WIDE), closest(sent, TALL)]
  const { sha256, default: _, ...rest } = item
  return {
    ...rest,
    url: wide.url,
    variants: { landscape: wide.url, portrait: tall.url },
    orientation: 'universal',
    dimensions: wide.width ? `${wide.width}×${wide.height}` : item.dimensions,
    // It describes one file.
    sha256: wide.url === item.url && tall.url === item.url ? sha256 : null,
    video: wide.video ?? null,
    portraitVideo: tall.video && tall.video !== wide.video ? tall.video : null,
    variations: sent.map((v) => ({ ...v })),
  }
}

/** The shape of the screen; a narrow window on a wide screen does not change it. */
export function useScreenRatio() {
  // Read again when the device turns.
  const { width, height } = useWindowSize()
  return computed(() => {
    const [w, h] = [width.value, height.value]
    const { width: sw, height: sh } = window.screen
    return sw && sh ? sw / sh : w && h ? w / h : WIDE
  })
}