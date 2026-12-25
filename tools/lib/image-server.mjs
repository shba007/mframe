/** Talks to the image server. The model is fixed. */
export const MODEL = 'minimax-h3-image-33.1b-q3-k-m-uncensored'
const CUTOUT_MODEL = 'sam2.1-hiera-large'

const MAX_RESPONSE = 80 * 1024 * 1024

/** An error that trying again cannot fix. */
export class FatalError extends Error {}

const authorize = (apiKey) => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {})

/** Stops before any work if the server does not offer the model. */
export async function requireModel({ apiBase, apiKey }) {
  const resp = await fetch(`${apiBase}/models`, {
    headers: authorize(apiKey),
    signal: AbortSignal.timeout(15_000),
  }).catch((err) => {
    throw new FatalError(`The image server at ${apiBase} does not answer: ${err.message}`)
  })
  if (resp.status === 401 || resp.status === 403)
    throw new FatalError('The server refused the key. Set RUNE_API_KEY.')
  if (!resp.ok) throw new FatalError(`Could not list the models: HTTP ${resp.status}`)
  const { data } = await resp.json()
  if (!data?.some((m) => m.id === MODEL))
    throw new FatalError(`The server does not offer ${MODEL}.`)
}

/**
 * Sends one request. What may pass by itself (no connection, busy, server error) is tried
 * again, and a server that stays away stops the whole run instead of failing every picture.
 */
async function send({ apiBase, apiKey, timeoutMs, waitMs = 3000 }, route, body) {
  const json = !(body instanceof FormData)
  for (let attempt = 1; ; attempt++) {
    let problem
    try {
      const resp = await fetch(`${apiBase}${route}`, {
        method: 'POST',
        headers: { ...(json && { 'Content-Type': 'application/json' }), ...authorize(apiKey) },
        body: json ? JSON.stringify(body) : body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (resp.ok) {
        if (Number(resp.headers.get('content-length')) > MAX_RESPONSE)
          throw new FatalError('The image server sent too much data')
        return await resp.json().catch(() => null)
      }
      const text = (await resp.text().catch(() => '')).slice(0, 300)
      const message = `The image server answered HTTP ${resp.status}: ${text}`
      if (resp.status === 401 || resp.status === 403)
        throw new FatalError('The image server refused the key. Set RUNE_API_KEY.')
      // Only this picture is refused; the next one may be fine.
      if (resp.status < 500 && resp.status !== 408 && resp.status !== 429)
        throw Object.assign(new Error(message), { refused: true })
      problem = new Error(message)
    } catch (err) {
      if (err instanceof FatalError || err.refused) throw err
      if (err.name === 'TimeoutError')
        throw new Error(
          `The image server took longer than the time limit of ${Math.ceil(timeoutMs / 1000)} s`,
          {
            cause: err,
          },
        )
      problem = new FatalError(`The image server at ${apiBase} does not answer: ${err.message}`)
    }
    if (attempt === 3) throw problem
    await new Promise((resolve) => setTimeout(resolve, waitMs * attempt ** 2))
  }
}

function pictureIn(body) {
  const base64 = body?.data?.[0]?.b64_json
  if (typeof base64 !== 'string' || !base64) throw new Error('The image server sent no picture')
  return Buffer.from(base64, 'base64')
}

/** Sends the canvas and returns the picture the model made, as image bytes. */
export async function paintCanvas(server, { png, prompt, size, seed }) {
  const form = new FormData()
  form.append('model', MODEL)
  form.append('prompt', prompt)
  form.append('size', size)
  form.append('n', '1')
  form.append('seed', String(seed))
  form.append('response_format', 'b64_json')
  form.append('image', new Blob([png], { type: 'image/png' }), 'canvas.png')
  return pictureIn(await send(server, '/images/edits', form))
}

/** Paints a new picture from a description. The same seed gives the same picture. */
export async function paintScene(server, { prompt, size, seed }) {
  const body = { model: MODEL, prompt, size, seed, n: 1, response_format: 'b64_json' }
  return pictureIn(await send(server, '/images/generations', body))
}

/** Finds the thing at a `point` [x, y] or in a `box` [left, top, right, bottom], in pixels. */
export async function cutOut(server, { png, point, box }) {
  const body = await send(server, '/images/segmentations', {
    model: CUTOUT_MODEL,
    image: `data:image/png;base64,${png.toString('base64')}`,
    ...(box ? { box } : { point }),
  })
  if (typeof body?.class_map !== 'string') throw new Error('The image server sent no cut-out')
  return Buffer.from(body.class_map.split(',')[1], 'base64')
}

/** The options every tool that paints has in common. */
export const SERVER_OPTIONS = {
  'api-base': { type: 'string', default: 'http://127.0.0.1:8081/v1' },
  'timeout-ms': { type: 'string', default: '600000' },
}

export function serverFrom(values, env = process.env) {
  const timeoutMs = Number(values['timeout-ms'])
  if (!(timeoutMs >= 1000)) throw new Error('--timeout-ms needs a number of at least 1000')
  return {
    apiBase: values['api-base'].replace(/\/+$/, ''),
    apiKey: env.RUNE_API_KEY || '',
    timeoutMs,
  }
}