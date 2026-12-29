import type { Delivery, DeliveryOutcome, SyncCheck, SyncResult } from '@/types/app'

const list = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** What is wrong with a device that did not get a wallpaper, and what to do about it. */
export function outcomeText(outcome: DeliveryOutcome): string {
  switch (outcome) {
    case 'synced':
      return ''
    case 'offline':
      return 'It did not answer. It catches up once MFrame is open there.'
    case 'needs-pairing':
      return 'It needs pairing again.'
    case 'needs-update':
      return 'Update MFrame there to get this wallpaper.'
    case 'failed':
      return 'It could not take this wallpaper.'
  }
}

/** Names the devices that did not get a wallpaper. A lost pairing has its own message. */
export function missedText(result: SyncResult): string {
  const missed = result.devices.filter(
    (d: Delivery) => d.outcome !== 'synced' && d.outcome !== 'needs-pairing',
  )
  if (missed.length === 0) return ''
  const [first] = missed
  const same = missed.every((d) => d.outcome === first!.outcome)
  const names = list(missed.map((d) => d.name))
  if (missed.length > 1 || !same) return `${names} did not get “${result.title}”. See Devices.`
  return `${names} did not get “${result.title}”. ${outcomeText(first!.outcome)}`
}

/** What "Sync now" found. */
export function checkText({ answered, silent }: Pick<SyncCheck, 'answered' | 'silent'>): {
  text: string
  ok: boolean
} {
  if (silent.length > 0) {
    const others = answered.length > 0 ? ` ${list(answered)} answered.` : ''
    const text = `No answer from ${list(silent)}. Open MFrame there, on the same Wi-Fi.${others}`
    return { text, ok: false }
  }
  if (answered.length > 0) return { text: `Up to date with ${list(answered)}`, ok: true }
  return { text: 'No paired device to sync with', ok: false }
}