import type { Variation } from '@/types/app'
import { variationRatio } from '@/utils/variations'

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
 * from the registry so the gallery can reserve space up front.
 */
export function variationSize(variation: Variation, measured?: Size): Size {
  if (measured) return measured
  const { width, height } = variation
  return width && height ? { width, height } : { width: variationRatio(variation), height: 1 }
}