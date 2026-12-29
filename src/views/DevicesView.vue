<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useIntervalFn, useLocalStorage } from '@vueuse/core'
import QrPairPanel from '@/components/QrPairPanel.vue'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import { keepPairingOpen } from '@/services/native'
import { outcomeText } from '@/utils/syncResult'
import { askLocalNetwork, checkLocalNetwork, localNetworkBlocked } from '@/utils/localNetwork'
import type { DiscoveredPeer } from '@/types/app'

const store = useWallpaperStore()
const notify = useAppNotification()

// Other devices can pair only while this page is open, and for a minute after.
useIntervalFn(
  () => {
    if (document.visibilityState === 'visible') void keepPairingOpen()
  },
  15_000,
  { immediateCallback: true },
)

// Asked once by itself, here where it is clear what for. After that there is a button.
const askedForNetwork = useLocalStorage('mframe-asked-local-network', false)
onMounted(() => {
  checkLocalNetwork()
  if (!localNetworkBlocked.value || askedForNetwork.value) return
  askedForNetwork.value = true
  askLocalNetwork()
})

/** What to know about a paired device that is not in step, if anything. */
function peerNote(peer: DiscoveredPeer): string {
  if (!peer.paired) return ''
  const outcome = store.deliveries[peer.deviceId]
  if (outcome && outcome !== 'synced') return outcomeText(outcome)
  return peer.online ? '' : 'Offline. It catches up once MFrame is open there.'
}

const manualHost = ref('')
const manualPort = ref(47831)
const manualPin = ref('')
const showManualPair = ref(false)

const pairingPeerId = ref<string | null>(null)
const peerPinInput = ref('')

// "Pair again" elsewhere in the app leads straight to the device.
const route = useRoute()
watch(
  () => route.query.pair,
  async (deviceId) => {
    if (typeof deviceId !== 'string') return
    pairingPeerId.value = deviceId
    await nextTick()
    // Below the QR code on a phone.
    const row = document.querySelector(`[data-peer="${CSS.escape(deviceId)}"]`)
    row?.scrollIntoView?.({ block: 'center' })
  },
  { immediate: true, flush: 'post' },
)

const hostAddress = computed(() => {
  const snap = store.snapshot
  if (!snap) return '—'
  return `${snap.host || '127.0.0.1'}:${snap.port}`
})

function isValidPin(pin: string): boolean {
  return /^\d{6}$/.test(pin.trim())
}

async function handlePairManual() {
  const host = manualHost.value.trim()
  const port = Number(manualPort.value)
  const pin = manualPin.value.trim()
  if (!host || !isValidPin(pin)) {
    notify.showToast('Enter a host IP and 6-digit pairing code.', 'error')
    return
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    notify.showToast('Enter a valid port between 1 and 65535.', 'error')
    return
  }
  const ok = await store.pair(host, port, pin)
  if (ok) {
    manualPin.value = ''
    showManualPair.value = false
  }
}

function toggleManualPair() {
  showManualPair.value = !showManualPair.value
  if (showManualPair.value) {
    pairingPeerId.value = null
    peerPinInput.value = ''
  }
}

function togglePeerPair(deviceId: string) {
  if (pairingPeerId.value === deviceId) {
    pairingPeerId.value = null
    peerPinInput.value = ''
  } else {
    pairingPeerId.value = deviceId
    peerPinInput.value = ''
    showManualPair.value = false
  }
}

async function handlePairDiscovered(host: string, port: number) {
  const pin = peerPinInput.value.trim()
  if (!isValidPin(pin)) {
    notify.showToast('Enter the 6-digit code shown on that device.', 'error')
    return
  }
  const ok = await store.pair(host, port, pin)
  if (ok) {
    pairingPeerId.value = null
    peerPinInput.value = ''
  }
}
</script>

<template>
  <main
    class="safe-pt safe-pb mx-auto min-h-screen w-full max-w-5xl space-y-3 px-3 sm:px-5 lg:px-6"
  >
    <section
      v-if="localNetworkBlocked"
      role="alert"
      class="flex items-center justify-between gap-3 rounded-[12px] border border-danger/50 bg-surface px-4 py-3.5"
    >
      <p class="text-xs text-text-primary">
        Android keeps MFrame from reaching your other devices. Allow “Nearby devices” to pair and
        sync over your Wi-Fi.
      </p>
      <button
        type="button"
        class="shrink-0 cursor-pointer rounded-[8px] bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity duration-150 hover:opacity-90"
        @click="askLocalNetwork()"
      >
        Allow
      </button>
    </section>
    <section
      v-if="store.snapshot?.serverProblem"
      role="alert"
      class="rounded-[12px] border border-danger/50 bg-surface px-4 py-3.5 text-xs text-text-primary"
    >
      Other devices cannot reach this one. {{ store.snapshot.serverProblem }}
    </section>

    <!-- Top 4-cell hairline status strip -->
    <section
      class="grid grid-cols-2 overflow-hidden rounded-[12px] border border-border-subtle bg-surface sm:grid-cols-4"
    >
      <div class="border-b border-r border-border-subtle p-3.5 sm:border-b-0">
        <p class="mf-label">LAN Address</p>
        <p class="mf-value mt-1 truncate text-base font-semibold">{{ hostAddress }}</p>
      </div>
      <div class="border-b border-border-subtle p-3.5 sm:border-b-0 sm:border-r">
        <p class="mf-label">Paired</p>
        <p class="mf-value mt-1 text-2xl font-semibold">{{ store.pairedCount }}</p>
      </div>
      <div class="border-r border-border-subtle p-3.5">
        <p class="mf-label">Online</p>
        <p class="mf-value mt-1 flex items-center gap-2 text-2xl font-semibold">
          <span>{{ store.onlineCount }}</span>
          <span
            v-if="store.onlineCount > 0"
            class="h-2 w-2 rounded-full bg-success"
            aria-hidden="true"
          />
        </p>
      </div>
      <div class="flex items-center justify-end p-3.5">
        <button
          type="button"
          class="w-full cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-4 py-2 text-xs font-semibold text-text-primary transition-colors duration-150 hover:border-accent hover:text-accent active:scale-[0.99] sm:w-auto"
          @click="store.triggerSync()"
        >
          Sync now
        </button>
      </div>
    </section>

    <div class="grid grid-cols-1 gap-3 lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-start">
      <!-- Primary: QR Code Pairing -->
      <QrPairPanel />

      <!-- Discovered & Paired LAN Devices (OTP Fallback) -->
      <section class="overflow-hidden rounded-[12px] border border-border-subtle bg-surface">
        <div class="border-b border-border-subtle px-4 py-3">
          <p class="mf-label">Local Network</p>
          <h2 class="mt-0.5 font-display text-lg font-semibold text-text-primary">LAN Devices</h2>
        </div>

        <div
          v-if="!store.snapshot?.peers.length"
          class="flex flex-col items-center justify-center border-b border-border-subtle px-4 py-12 text-center"
        >
          <p class="font-display text-base font-semibold text-text-primary">No devices found yet</p>
          <p class="mt-1 max-w-xs text-xs text-text-secondary">
            Open MFrame on another device on the same Wi-Fi, or scan its QR code.
          </p>
        </div>

        <div v-else class="divide-y divide-border-subtle border-b border-border-subtle">
          <div
            v-for="peer in store.snapshot.peers"
            :key="peer.deviceId"
            :data-peer="peer.deviceId"
            class="px-4 py-3.5"
          >
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span
                    class="h-2 w-2 shrink-0 rounded-full"
                    :class="peer.needsPairing ? 'bg-danger' : peer.online ? 'bg-success' : 'bg-dim'"
                  />
                  <p class="truncate text-sm font-medium text-text-primary">{{ peer.name }}</p>
                  <span
                    class="shrink-0 rounded-[5px] border border-border-subtle bg-surface-elevated px-1.5 py-0.5 font-display text-[9px] font-semibold uppercase tracking-[0.08em] text-text-muted"
                  >
                    {{ peer.platform }}
                  </span>
                </div>
                <p class="mt-0.5 font-mono text-[11px] text-text-muted">
                  {{ peer.host }}:{{ peer.port }}
                </p>
                <p v-if="peer.needsPairing" class="mt-1 text-xs text-danger">
                  Needs pairing again. Wallpapers do not reach it.
                </p>
                <p v-if="peerNote(peer)" class="mt-1 text-xs text-text-secondary">
                  {{ peerNote(peer) }}
                </p>
              </div>

              <button
                v-if="peer.paired"
                type="button"
                class="shrink-0 cursor-pointer rounded-[8px] border border-danger/40 bg-surface-elevated px-3 py-1.5 text-xs font-medium text-danger transition-colors duration-150 hover:bg-danger hover:text-white"
                @click="store.unpair(peer.deviceId)"
              >
                Unpair
              </button>
              <div v-else class="flex shrink-0 items-center gap-2">
                <button
                  v-if="peer.needsPairing"
                  type="button"
                  class="cursor-pointer px-1.5 py-1.5 text-xs font-medium text-text-secondary transition-colors duration-150 hover:text-danger"
                  @click="store.unpair(peer.deviceId)"
                >
                  Remove
                </button>
                <button
                  type="button"
                  class="cursor-pointer rounded-[8px] bg-accent px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity duration-150 hover:opacity-90"
                  @click="togglePeerPair(peer.deviceId)"
                >
                  {{ peer.needsPairing ? 'Pair again' : 'Pair' }}
                </button>
              </div>
            </div>

            <div class="expand-panel" :data-open="!peer.paired && pairingPeerId === peer.deviceId">
              <div class="expand-inner">
                <p v-if="peer.needsPairing" class="mt-3 text-xs text-text-secondary">
                  Open Devices in MFrame on {{ peer.name }}, tap “Show 6-digit code” and enter it
                  here.
                </p>
                <div class="mt-3 flex items-center gap-2 border-t border-border-subtle pt-3">
                  <input
                    v-model="peerPinInput"
                    type="text"
                    inputmode="numeric"
                    maxlength="6"
                    placeholder="6-digit OTP"
                    class="w-full rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                    @keyup.enter="handlePairDiscovered(peer.host, peer.port)"
                  />
                  <button
                    type="button"
                    class="shrink-0 cursor-pointer rounded-[8px] bg-accent px-4 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
                    @click="handlePairDiscovered(peer.host, peer.port)"
                  >
                    Connect
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- "Other" manual IP + OTP fallback row -->
        <div class="bg-surface-elevated px-4 py-3.5">
          <button
            type="button"
            class="flex w-full cursor-pointer items-center justify-between gap-3 text-left"
            :aria-expanded="showManualPair"
            @click="toggleManualPair"
          >
            <div class="min-w-0">
              <p class="mf-label">Manual Fallback</p>
              <p class="mt-0.5 text-sm font-medium text-text-primary">Other (IP + 6-digit OTP)</p>
            </div>
            <span
              class="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-border-subtle bg-surface text-text-secondary transition-transform duration-150"
              :class="showManualPair ? 'rotate-180 text-accent' : ''"
              aria-hidden="true"
            >
              <svg
                xmlns="http://www.w3.org/2000/svg"
                class="h-3.5 w-3.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </span>
          </button>

          <div class="expand-panel" :data-open="showManualPair">
            <div class="expand-inner">
              <div class="mt-3 space-y-2 border-t border-border-subtle pt-3">
                <div class="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
                  <input
                    v-model="manualHost"
                    type="text"
                    placeholder="192.168.1.24"
                    class="min-w-0 w-full rounded-[8px] border border-border-subtle bg-surface px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                  />
                  <input
                    v-model.number="manualPort"
                    type="number"
                    class="min-w-0 w-full rounded-[8px] border border-border-subtle bg-surface px-3 py-2 font-mono text-xs text-text-primary focus:border-accent focus:outline-none"
                  />
                </div>
                <div class="flex items-center gap-2">
                  <input
                    v-model="manualPin"
                    type="text"
                    inputmode="numeric"
                    maxlength="6"
                    placeholder="6-digit OTP"
                    class="min-w-0 flex-1 rounded-[8px] border border-border-subtle bg-surface px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
                    @keyup.enter="handlePairManual"
                  />
                  <button
                    type="button"
                    class="shrink-0 cursor-pointer rounded-[8px] bg-accent px-5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90"
                    @click="handlePairManual"
                  >
                    Pair
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </main>
</template>