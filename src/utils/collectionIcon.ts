const svg = (shapes: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shapes}</svg>`

export const ALL_ICON = svg(
  '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
)

const FALLBACK_ICON = svg(
  '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
)

const MAX_ICON_LENGTH = 8192

/**
 * A CSS `url()` for an icon mask. Registry SVG is untrusted, so it is only ever loaded as
 * an image (scripts cannot run there) and never inserted into the page as markup.
 */
export function iconMaskUrl(icon?: string | null): string {
  let markup = icon?.trim() ?? ''
  if (!markup.startsWith('<svg') || markup.length > MAX_ICON_LENGTH) markup = FALLBACK_ICON
  if (!markup.includes('xmlns=')) {
    markup = markup.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  return `url("data:image/svg+xml,${encodeURIComponent(markup)}")`
}