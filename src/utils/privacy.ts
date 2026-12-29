import type { WallpaperItem } from '@/types/app'

// `looks_private` in models.rs looks for the same words.
const PRIVATE = /nsfw|nud(e|ity)|erotic|explicit/i

/**
 * Whether a wallpaper is from an NSFW collection. Those stay on this device unless the user sends
 * them. `collection` is what else is known of where it is from, such as its name and address.
 */
export function isPrivate(item: WallpaperItem, collection: string[] = []): boolean {
  const files = (item.variations ?? []).map((version) => version.url)
  return [item.id, item.title, item.category, item.url, ...(item.tags ?? []), ...files]
    .concat(collection)
    .some((text) => PRIVATE.test(text ?? ''))
}