import { describe, expect, it } from 'vite-plus/test'
import { buildPairingUri, buildQrSvg, parsePairingPayload } from '@/utils/pairingQr'

describe('pairingQr', () => {
  it('round-trips mframe://pair URIs', () => {
    const uri = buildPairingUri({
      host: '192.168.1.42',
      port: 47831,
      pin: '123456',
      deviceId: 'dev-1',
      name: 'Desk PC',
      platform: 'windows',
    })
    const parsed = parsePairingPayload(uri)
    expect(parsed).toEqual({
      host: '192.168.1.42',
      port: 47831,
      pin: '123456',
      deviceId: 'dev-1',
      name: 'Desk PC',
      platform: 'windows',
    })
  })

  it('supports JSON payloads and rejects invalid ports or OTPs', () => {
    expect(parsePairingPayload('{"host":"10.0.0.5","port":47831,"pin":"654321"}')).toMatchObject({
      host: '10.0.0.5',
      port: 47831,
      pin: '654321',
    })
    expect(parsePairingPayload('mframe://pair?host=10.0.0.5&port=0&pin=123456')).toBeNull()
    expect(parsePairingPayload('mframe://pair?host=10.0.0.5&port=47831&pin=12ab56')).toBeNull()
    expect(parsePairingPayload('https://example.com')).toBeNull()
  })

  it('encodes QR SVG path with non-zero matrix size', () => {
    const svg = buildQrSvg('mframe://pair?host=192.168.1.42&port=47831&pin=123456')
    expect(svg.size).toBeGreaterThan(20)
    expect(svg.path).toContain('M')
  })
})