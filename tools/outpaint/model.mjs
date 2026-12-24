/** Talks to the image server. The model is fixed. */
export const MODEL = 'minimax-h3-image-33.1b-q3-k-m-uncensored'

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

/** Sends the canvas and returns the picture the model made, as image bytes. */
export async function paintCanvas({ apiBase, apiKey, timeoutMs }, { png, prompt, size, seed }) {
  const form = new FormData()
  form.append('model', MODEL)
  form.append('prompt', prompt)
  form.append('size', size)
  form.append('n', '1')
  form.append('seed', String(seed))
  form.append('response_format', 'b64_json')
  form.append('image', new Blob([png], { type: 'image/png' }), 'canvas.png')
  const resp = await fetch(`${apiBase}/images/edits`, {
    method: 'POST',
    headers: authorize(apiKey),
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!resp.ok) {
    const text = (await resp.text().catch(() => '')).slice(0, 300)
    const message = `The image server answered HTTP ${resp.status}: ${text}`
    const permanent = resp.status < 500 && resp.status !== 408 && resp.status !== 429
    throw permanent ? new FatalError(message) : new Error(message)
  }
  if (Number(resp.headers.get('content-length')) > MAX_RESPONSE)
    throw new Error('The image server sent too much data')
  const body = await resp.json().catch(() => null)
  const base64 = body?.data?.[0]?.b64_json
  if (typeof base64 !== 'string' || !base64) throw new Error('The image server sent no picture')
  return Buffer.from(base64, 'base64')
}