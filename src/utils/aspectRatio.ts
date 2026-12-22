import type { WallpaperItem } from '@/types/app'
import { hasDualVariants, inferOrientation } from '@/services/native'

export interface Size {
  width: number
  height: number
}

const COMMON_RATIOS: Array<[number, number]> = [
  [1, 1],
  [5, 4],
  [4, 3],
  [3, 2],
  [16, 10],
  [5, 3],
  [16, 9],
  [2, 1],
  [21, 9],
  [32, 9],
  [4, 5],
  [3, 4],
  [2, 3],
  [10, 16],
  [3, 5],
  [9, 16],
  [1, 2],
  [9, 20],
  [9, 21],
]

export function parseDimensions(raw: string | null | undefined): Size | null {
  const match = raw?.match(/(\d+)\s*[×x]\s*(\d+)/)
  if (!match) return null
  const width = Number(match[1])
  const height = Number(match[2])
  return width > 0 && height > 0 ? { width, height } : null
}

/** Names the closest common ratio (within 1.2 %), otherwise `1.52:1`. */
export function formatAspectRatio(size: Size | null | undefined): string {
  if (!size || size.width <= 0 || size.height <= 0) return '—'
  const ratio = size.width / size.height
  let best: [number, number] | null = null
  let bestError = 0.012
  for (const [w, h] of COMMON_RATIOS) {
    const error = Math.abs(ratio - w / h) / (w / h)
    if (error < bestError) {
      best = [w, h]
      bestError = error
    }
  }
  if (best) return `${best[0]}:${best[1]}`
  return ratio >= 1 ? `${ratio.toFixed(2)}:1` : `1:${(1 / ratio).toFixed(2)}`
}

/**
 * Size of the image that is actually shown: measured once loaded, otherwise
 * estimated from the registry so the gallery can reserve space up front.
 */
export function itemSize(item: WallpaperItem, isDesktop: boolean, measured?: Size): Size {
  if (measured) return measured
  // `dimensions` describes `url`, not the per-orientation variants.
  if (hasDualVariants(item)) {
    return isDesktop ? { width: 16, height: 9 } : { width: 9, height: 20 }
  }
  const parsed = parseDimensions(item.dimensions)
  if (parsed) return parsed
  const orientation = inferOrientation(item)
  if (orientation === 'landscape') return { width: 16, height: 9 }
  if (orientation === 'portrait') return { width: 9, height: 16 }
  return { width: 4, height: 5 }
}