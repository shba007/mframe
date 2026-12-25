/** Decides where the whole original goes on each screen shape. Nothing here ever crops. */

export const TARGETS = {
  landscape: { width: 1920, height: 1080 },
  // As tall as current phones. A shorter phone trims only the added top and bottom.
  portrait: { width: 1080, height: 2400 },
}

// Below this share of the canvas the result would be more invention than original.
const MIN_COVERAGE = 0.1
// The image server answers in steps of 32 px.
const STEP = 32

/**
 * Scales the original uniformly until it touches two opposite edges of the target, and
 * centres it. `fits` means it already fills the target, so there is nothing to add.
 */
export function planLayout(source, target) {
  const scale = Math.min(target.width / source.width, target.height / source.height)
  const width = Math.min(target.width, Math.round(source.width * scale))
  const height = Math.min(target.height, Math.round(source.height * scale))
  const gapX = target.width - width
  const gapY = target.height - height
  const canvas = {
    width: Math.ceil(target.width / STEP) * STEP,
    height: Math.ceil(target.height / STEP) * STEP,
  }
  const margin = {
    x: Math.floor((canvas.width - target.width) / 2),
    y: Math.floor((canvas.height - target.height) / 2),
  }
  const fits = gapX <= 2 && gapY <= 2
  if (!fits && (width * height) / (target.width * target.height) < MIN_COVERAGE) {
    throw new Error(
      `${source.width}×${source.height} would fill under ${MIN_COVERAGE * 100}% of a ` +
        `${target.width}×${target.height} screen`,
    )
  }
  return {
    fits,
    target,
    canvas,
    margin,
    axis: gapX > gapY ? 'x' : 'y',
    box: { x: Math.floor(gapX / 2), y: Math.floor(gapY / 2), width, height },
  }
}

/** Bar colours in the order they are tried. White is the one the model replaces best. */
export const BARS = [
  { name: 'white', value: 255 },
  { name: 'black', value: 0 },
]

/** Wording for one item: `scene` is one text, or `{ landscape, portrait }`. */
export function sceneFor(item, shape) {
  const scene = item?.scene?.[shape] ?? item?.scene
  return typeof scene === 'string' ? scene.trim() : ''
}

/** The original on the model's canvas, with plain bars where the picture has to continue. */
export function drawCanvas(image, plan, bar) {
  const { canvas, box, margin } = plan
  const data = Buffer.alloc(canvas.width * canvas.height * 3, bar.value)
  for (let y = 0; y < box.height; y++) {
    const to = ((y + box.y + margin.y) * canvas.width + box.x + margin.x) * 3
    image.data.copy(data, to, y * box.width * 3, (y + 1) * box.width * 3)
  }
  return { ...canvas, data }
}

/**
 * The model copies whatever it is told to keep, bars included, so it is asked to replace
 * the bars and nothing else. The original's pixels are put back afterwards. Titles are
 * left out: some do not describe their picture. `scene` says what continues where.
 */
export function buildPrompt(plan, bar, scene = '') {
  const wide = plan.axis === 'x'
  const sides = wide ? 'on the left and right' : 'at the top and bottom'
  const grow = wide
    ? 'the scene at the left edge continues further left and the scene at the right edge continues further right'
    : 'the scene at the top edge continues far upwards and the scene at the bottom edge continues far downwards'
  return [
    `Remove the ${bar.name} bars ${sides}.`,
    `Fill the whole ${wide ? 'wide' : 'tall'} picture with one continuous image: ${scene || `${grow}, and anything cut off by an edge is completed naturally`}.`,
    `The photo in the middle keeps its exact size and place; the picture gets ${wide ? 'wider' : 'taller'}, not zoomed.`,
    'Same place, light, focus, texture and grain.',
    'Exactly the same colours, contrast and saturation as the photo.',
    `Do not add people, text, logos, frames or a second copy of the subject. One seamless full-frame picture, no ${bar.name} bars left.`,
  ].join(' ')
}