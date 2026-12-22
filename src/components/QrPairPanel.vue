<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useClipboard, useIntervalFn } from '@vueuse/core'
import jsQR from 'jsqr'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import { buildPairingUri, buildQrSvg, parsePairingPayload } from '@/utils/pairingQr'

const store = useWallpaperStore()
const notify = useAppNotification()
const { copy, isSupported: clipboardSupported } = useClipboard({ legacy: true })

type PairMode = 'show' | 'scan'
const mode = ref<PairMode>('show')

const remainingTtl = ref(30)
const isRefreshing = ref(false)
const cameraActive = ref(false)
const cameraStarting = ref(false)
const cameraError = ref<string | null>(null)
const pasteInput = ref('')
const isPairing = ref(false)

const videoRef = ref<HTMLVideoElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)

let mediaStream: MediaStream | null = null
let scanRafId: number | null = null
let lastScanAt = 0
const scanCanvas = typeof document !== 'undefined' ? document.createElement('canvas') : null

const pairingUri = computed(() => {
  const snap = store.snapshot
  if (!snap) return ''
  return buildPairingUri({
    host: snap.host || '127.0.0.1',
    port: snap.port,
    pin: snap.pairingPin,
    deviceId: snap.settings.deviceId,
    name: snap.settings.deviceName,
    platform: snap.platform,
  })
})

const qrSvg = computed(() => (pairingUri.value ? buildQrSvg(pairingUri.value) : null))

const hostLabel = computed(() => {
  const snap = store.snapshot
  if (!snap) return '—'
  return `${snap.host || '127.0.0.1'}:${snap.port}`
})

watch(
  () => [store.snapshot?.pairingPin, store.snapshot?.pairingPinTtl] as const,
  ([, ttl]) => {
    if (typeof ttl === 'number' && ttl > 0) {
      remainingTtl.value = ttl
    }
  },
  { immediate: true },
)

async function refreshQrCode() {
  if (isRefreshing.value) return
  isRefreshing.value = true
  try {
    await store.refreshSnapshot()
  } finally {
    isRefreshing.value = false
  }
}

const { pause: pauseTtlTimer, resume: resumeTtlTimer } = useIntervalFn(
  () => {
    if (mode.value !== 'show') return
    if (remainingTtl.value <= 1) {
      void refreshQrCode()
    } else {
      remainingTtl.value -= 1
    }
  },
  1000,
  { immediate: true },
)

async function copyPairingLink() {
  if (!pairingUri.value) return
  if (clipboardSupported.value) {
    await copy(pairingUri.value)
    notify.showToast('Copied pairing link')
  } else {
    notify.showToast('Clipboard unavailable on this device', 'error')
  }
}

async function completePair(raw: string) {
  if (isPairing.value) return false
  const parsed = parsePairingPayload(raw)
  if (!parsed) {
    notify.showToast('Invalid MFrame QR code or pairing link.', 'error')
    return false
  }
  if (parsed.deviceId && parsed.deviceId === store.snapshot?.settings.deviceId) {
    notify.showToast('That QR code belongs to this device.', 'error')
    return false
  }

  isPairing.value = true
  stopCamera()
  try {
    const ok = await store.pair(parsed.host, parsed.port, parsed.pin)
    if (ok) {
      pasteInput.value = ''
      mode.value = 'show'
    }
    return ok
  } finally {
    isPairing.value = false
  }
}

function stopCamera() {
  if (scanRafId !== null) {
    cancelAnimationFrame(scanRafId)
    scanRafId = null
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop()
    }
    mediaStream = null
  }
  if (videoRef.value) {
    videoRef.value.srcObject = null
  }
  cameraActive.value = false
  cameraStarting.value = false
}

function decodeCanvasFrame(canvas: HTMLCanvasElement): string | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || canvas.width === 0 || canvas.height === 0) return null
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const decoded = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: 'attemptBoth',
  })
  return decoded?.data ?? null
}

function scanLoop(ts: number) {
  if (!cameraActive.value) return
  const video = videoRef.value
  if (video && scanCanvas && video.readyState >= 2 && ts - lastScanAt >= 160) {
    lastScanAt = ts
    const maxDim = 720
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight, 1))
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    scanCanvas.width = width
    scanCanvas.height = height
    const ctx = scanCanvas.getContext('2d', { willReadFrequently: true })
    if (ctx) {
      ctx.drawImage(video, 0, 0, width, height)
      const data = decodeCanvasFrame(scanCanvas)
      if (data) {
        void completePair(data)
        return
      }
    }
  }
  scanRafId = requestAnimationFrame(scanLoop)
}

async function startCamera() {
  if (cameraActive.value || cameraStarting.value) return
  cameraError.value = null

  if (!navigator.mediaDevices?.getUserMedia) {
    cameraError.value = 'Camera unavailable here. Scan a QR image or paste the link below.'
    return
  }

  cameraStarting.value = true
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    })
    if (mode.value !== 'scan') {
      for (const track of stream.getTracks()) track.stop()
      return
    }
    mediaStream = stream
    await nextTick()
    const video = videoRef.value
    if (video) {
      video.srcObject = stream
      await video.play()
    }
    cameraActive.value = true
    lastScanAt = 0
    scanRafId = requestAnimationFrame(scanLoop)
  } catch (error) {
    stopCamera()
    const message = error instanceof Error ? error.message : 'Camera permission denied.'
    cameraError.value = `${message} Scan an image or use the OTP fallback instead.`
  } finally {
    cameraStarting.value = false
  }
}

function triggerImagePick() {
  fileInputRef.value?.click()
}

async function handleImagePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !scanCanvas) return

  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('Could not read selected image.'))
      img.src = url
    })
    const maxDim = 1080
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight, 1))
    scanCanvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
    scanCanvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
    const ctx = scanCanvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      notify.showToast('Unable to decode QR image.', 'error')
      return
    }
    ctx.drawImage(img, 0, 0, scanCanvas.width, scanCanvas.height)
    const data = decodeCanvasFrame(scanCanvas)
    if (!data) {
      notify.showToast('No QR code found in that image.', 'error')
      return
    }
    await completePair(data)
  } catch (error) {
    notify.showToast(error instanceof Error ? error.message : 'Failed to scan image.', 'error')
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function handlePasteSubmit() {
  await completePair(pasteInput.value)
}

watch(mode, (next) => {
  if (next === 'scan') {
    pauseTtlTimer()
    void startCamera()
  } else {
    stopCamera()
    resumeTtlTimer()
    void refreshQrCode()
  }
})

onBeforeUnmount(() => {
  pauseTtlTimer()
  stopCamera()
})
</script>

<template>
  <section class="overflow-hidden rounded-[12px] border border-border-subtle bg-surface">
    <!-- Header cell -->
    <div class="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3">
      <div>
        <p class="mf-label">Quick Pair · Primary</p>
        <h2 class="mt-0.5 font-display text-lg font-semibold text-text-primary">QR Pairing</h2>
      </div>
      <div v-if="mode === 'show'" class="text-right">
        <p class="mf-label">Refresh</p>
        <p class="mf-value text-xl font-semibold text-accent">
          {{ remainingTtl }}<sup class="ml-0.5 text-[9px]">S</sup>
        </p>
      </div>
    </div>

    <!-- Mode switcher cell -->
    <div
      class="grid grid-cols-2 border-b border-border-subtle bg-surface-elevated p-1"
      role="tablist"
      aria-label="QR pairing mode"
    >
      <button
        type="button"
        role="tab"
        :aria-selected="mode === 'show'"
        class="cursor-pointer rounded-[8px] px-3 py-2 text-xs font-semibold transition-colors duration-150"
        :class="
          mode === 'show' ? 'bg-accent text-white' : 'text-text-secondary hover:text-text-primary'
        "
        @click="mode = 'show'"
      >
        Show QR
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="mode === 'scan'"
        class="cursor-pointer rounded-[8px] px-3 py-2 text-xs font-semibold transition-colors duration-150"
        :class="
          mode === 'scan' ? 'bg-accent text-white' : 'text-text-secondary hover:text-text-primary'
        "
        @click="mode = 'scan'"
      >
        Scan QR
      </button>
    </div>

    <!-- Show QR body -->
    <div v-if="mode === 'show'" class="p-4">
      <div
        class="mx-auto flex w-fit items-center justify-center rounded-[10px] border border-border-subtle bg-white p-3"
      >
        <svg
          v-if="qrSvg"
          :viewBox="`0 0 ${qrSvg.size} ${qrSvg.size}`"
          class="h-44 w-44 sm:h-48 sm:w-48"
          shape-rendering="crispEdges"
          role="img"
          aria-label="MFrame pairing QR code"
        >
          <rect width="100%" height="100%" fill="#ffffff" />
          <path :d="qrSvg.path" fill="#0b0b0f" />
        </svg>
        <div v-else class="flex h-44 w-44 items-center justify-center text-xs text-text-muted">
          Generating QR...
        </div>
      </div>

      <p class="mt-3 text-center font-mono text-[11px] text-text-muted">{{ hostLabel }}</p>
      <p class="mt-1 text-center text-xs text-text-secondary">
        Scan from another MFrame device to pair instantly.
      </p>

      <div class="mt-4 grid grid-cols-2 gap-2">
        <button
          type="button"
          class="cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2.5 text-xs font-semibold text-text-primary transition-colors duration-150 hover:border-accent hover:text-accent active:scale-[0.99]"
          @click="copyPairingLink"
        >
          Copy link
        </button>
        <button
          type="button"
          class="cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2.5 text-xs font-semibold text-text-primary transition-colors duration-150 hover:border-accent"
          @click="store.rotatePin()"
        >
          New secret
        </button>
      </div>
    </div>

    <!-- Scan QR body -->
    <div v-else class="space-y-3 p-4">
      <div
        class="relative mx-auto aspect-square w-full max-w-[16rem] overflow-hidden rounded-[10px] border border-border-subtle bg-black"
      >
        <video
          ref="videoRef"
          playsinline
          muted
          class="h-full w-full object-cover"
          :class="cameraActive ? 'opacity-100' : 'opacity-0'"
        />

        <div
          v-if="cameraActive"
          aria-hidden="true"
          class="pointer-events-none absolute inset-6 rounded-[8px] border-2 border-accent"
        />

        <div
          v-if="!cameraActive"
          class="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center"
        >
          <p class="text-xs font-medium text-white/80">
            {{ cameraStarting ? 'Starting camera...' : cameraError || 'Camera paused' }}
          </p>
          <button
            v-if="!cameraStarting"
            type="button"
            class="mt-1 cursor-pointer rounded-[8px] bg-accent px-4 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90"
            @click="startCamera"
          >
            Retry camera
          </button>
        </div>
      </div>

      <input
        ref="fileInputRef"
        type="file"
        accept="image/*"
        class="hidden"
        @change="handleImagePicked"
      />
      <button
        type="button"
        :disabled="isPairing"
        class="w-full cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-4 py-2 text-xs font-semibold text-text-primary transition-colors duration-150 hover:border-accent disabled:opacity-40"
        @click="triggerImagePick"
      >
        Scan QR image
      </button>

      <div class="flex items-center gap-2 border-t border-border-subtle pt-3">
        <input
          v-model="pasteInput"
          type="text"
          placeholder="Paste mframe://pair?..."
          class="min-w-0 flex-1 rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
          @keyup.enter="handlePasteSubmit"
        />
        <button
          type="button"
          :disabled="isPairing"
          class="shrink-0 cursor-pointer rounded-[8px] bg-accent px-3.5 py-2 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
          @click="handlePasteSubmit"
        >
          Connect
        </button>
      </div>
    </div>

    <!-- Footer OTP fallback strip -->
    <button
      type="button"
      class="flex w-full cursor-pointer items-center justify-between border-t border-border-subtle bg-surface-elevated px-4 py-3 text-left transition-colors duration-150 hover:bg-accent-bg"
      @click="store.revealPin()"
    >
      <div>
        <p class="mf-label">OTP Fallback</p>
        <p class="mt-0.5 text-xs font-medium text-text-primary">Show 6-digit code</p>
      </div>
      <span class="font-display text-xs font-semibold uppercase tracking-[0.06em] text-accent">
        Reveal
      </span>
    </button>
  </section>
</template>