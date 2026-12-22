import { encode } from 'uqr'

export interface PairingQrPayload {
  host: string
  port: number
  pin: string
  deviceId?: string
  name?: string
  platform?: string
}

export function buildPairingUri(payload: PairingQrPayload): string {
  const params = new URLSearchParams({
    host: payload.host.trim(),
    port: String(payload.port),
    pin: payload.pin.trim(),
  })
  if (payload.deviceId) params.set('id', payload.deviceId)
  if (payload.name) params.set('name', payload.name)
  if (payload.platform) params.set('platform', payload.platform)
  return `mframe://pair?${params.toString()}`
}

/**
 * Encodes text into a crisp SVG path + viewBox size without using `v-html`.
 */
export function buildQrSvg(text: string): { size: number; path: string } {
  const result = encode(text, { ecc: 'M', border: 2 })
  const commands: string[] = []
  for (let y = 0; y < result.size; y++) {
    const row = result.data[y]
    if (!row) continue
    for (let x = 0; x < result.size; x++) {
      if (row[x]) {
        commands.push(`M${x},${y}h1v1h-1z`)
      }
    }
  }
  return { size: result.size, path: commands.join('') }
}

export function parsePairingPayload(raw: string): PairingQrPayload | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  let host = ''
  let port = 0
  let pin = ''
  let deviceId: string | undefined
  let name: string | undefined
  let platform: string | undefined

  if (trimmed.toLowerCase().startsWith('mframe://')) {
    try {
      const parsed = new URL(trimmed)
      if (
        parsed.hostname !== 'pair' &&
        parsed.pathname !== '//pair' &&
        parsed.pathname !== '/pair'
      ) {
        return null
      }
      host = (parsed.searchParams.get('host') ?? '').trim()
      port = Number(parsed.searchParams.get('port'))
      pin = (parsed.searchParams.get('pin') ?? '').trim()
      deviceId = parsed.searchParams.get('id') ?? undefined
      name = parsed.searchParams.get('name') ?? undefined
      platform = parsed.searchParams.get('platform') ?? undefined
    } catch {
      return null
    }
  } else if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<PairingQrPayload>
      host = typeof parsed.host === 'string' ? parsed.host.trim() : ''
      port = Number(parsed.port)
      pin = typeof parsed.pin === 'string' ? parsed.pin.trim() : ''
      deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId : undefined
      name = typeof parsed.name === 'string' ? parsed.name : undefined
      platform = typeof parsed.platform === 'string' ? parsed.platform : undefined
    } catch {
      return null
    }
  } else {
    return null
  }

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !/^\d{6}$/.test(pin)) {
    return null
  }

  return { host, port, pin, deviceId, name, platform }
}