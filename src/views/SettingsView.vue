<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import { useDebounceFn } from '@vueuse/core'
import ThemeToggle from '@/components/ThemeToggle.vue'
import { useWallpaperStore } from '@/stores/wallpaper'
import { useAppNotification } from '@/composables/useAppNotification'
import { useAppUpdater } from '@/composables/useAppUpdater'
import { getStartup, isLocalFilePath, setStartup, stripQuotes } from '@/services/native'

const store = useWallpaperStore()
const notify = useAppNotification()
const { currentVersion, isChecking, isDownloading, checkForUpdate } = useAppUpdater()

const deviceName = ref('')
const registryUrls = ref<string[]>(['/store/curated.json'])
const newRegistryUrl = ref('')
const autoApply = ref(true)
const defaultRemoteTarget = ref('both')
const hydrated = ref(false)
const startWithWindows = ref(false)

onMounted(async () => {
  startWithWindows.value = await getStartup().catch(() => false)
})

async function lookForUpdate() {
  const found = await checkForUpdate()
  if (found === false) notify.showToast('MFrame is up to date')
  else if (found === null) notify.showToast('Could not check for updates', 'error')
}

async function toggleStartup(event: Event) {
  const enabled = (event.target as HTMLInputElement).checked
  try {
    await setStartup(enabled)
    startWithWindows.value = enabled
  } catch (error) {
    ;(event.target as HTMLInputElement).checked = startWithWindows.value
    notify.showToast(String(error), 'error')
  }
}

watch(
  () => store.snapshot?.settings,
  (settings) => {
    if (!settings) return
    if (!hydrated.value) {
      deviceName.value = settings.deviceName
      registryUrls.value = [...settings.registryUrls]
      autoApply.value = settings.autoApply
      defaultRemoteTarget.value = settings.defaultRemoteTarget
      hydrated.value = true
      return
    }
    if (deviceName.value.trim() === '' && settings.deviceName) {
      deviceName.value = settings.deviceName
    }
  },
  { immediate: true },
)

async function persistSettings(silent = true) {
  if (!hydrated.value) return
  const current = store.snapshot?.settings
  const next = {
    deviceName: deviceName.value.trim() || current?.deviceName || 'Device',
    registryUrls: registryUrls.value.map((u) => u.trim()).filter((u) => u.length > 0),
    autoApply: autoApply.value,
    defaultRemoteTarget: defaultRemoteTarget.value,
  }
  if (
    current &&
    current.deviceName === next.deviceName &&
    current.autoApply === next.autoApply &&
    current.defaultRemoteTarget === next.defaultRemoteTarget &&
    JSON.stringify(current.registryUrls) === JSON.stringify(next.registryUrls)
  ) {
    return
  }
  await store.saveSettings(next, { silent })
}

const debouncedPersistName = useDebounceFn(() => {
  void persistSettings(true)
}, 400)

watch(deviceName, () => {
  if (!hydrated.value) return
  void debouncedPersistName()
})

watch([autoApply, defaultRemoteTarget], () => {
  if (!hydrated.value) return
  void persistSettings(true)
})

function statusForUrl(url: string) {
  return store.registryStatuses.find((entry) => entry.url === url)
}

function isValidRegistryUrl(url: string): boolean {
  const cleaned = stripQuotes(url)
  return (
    cleaned.startsWith('/') ||
    cleaned.startsWith('https://') ||
    cleaned.startsWith('http://') ||
    isLocalFilePath(cleaned)
  )
}

async function addRegistryUrl() {
  const trimmed = stripQuotes(newRegistryUrl.value)
  if (!trimmed) {
    notify.showToast('Enter a registry URL or local file path first.', 'error')
    return
  }
  if (!isValidRegistryUrl(trimmed)) {
    notify.showToast(
      'Enter an http(s):// URL, /store/... path, file:// URI, or local file path.',
      'error',
    )
    return
  }
  if (registryUrls.value.includes(trimmed)) {
    notify.showToast('Registry URL is already added.', 'error')
    return
  }
  registryUrls.value = [...registryUrls.value, trimmed]
  newRegistryUrl.value = ''
  await persistSettings(false)
}

async function removeRegistryUrl(url: string) {
  registryUrls.value = registryUrls.value.filter((entry) => entry !== url)
  await persistSettings(true)
}

async function handleReloadRegistries() {
  await store.loadRegistries(registryUrls.value)
}
</script>

<template>
  <main
    class="safe-pt safe-pb mx-auto min-h-screen w-full max-w-5xl space-y-3 px-3 sm:px-5 lg:px-6"
  >
    <!-- Top 4-cell hairline status strip -->
    <section
      class="grid grid-cols-2 overflow-hidden rounded-[12px] border border-border-subtle bg-surface sm:grid-cols-4"
    >
      <div class="border-b border-r border-border-subtle p-3.5 sm:border-b-0">
        <p class="mf-label">Platform</p>
        <p class="mf-value mt-1 text-xl font-semibold uppercase">{{ store.platform }}</p>
      </div>
      <div class="border-b border-border-subtle p-3.5 sm:border-b-0 sm:border-r">
        <p class="mf-label">Sync Port</p>
        <p class="mf-value mt-1 text-xl font-semibold">{{ store.snapshot?.port ?? 47831 }}</p>
      </div>
      <div class="border-r border-border-subtle p-3.5">
        <p class="mf-label">Registries</p>
        <p class="mf-value mt-1 text-xl font-semibold">{{ registryUrls.length }}</p>
      </div>
      <div class="p-3.5">
        <p class="mf-label">Auto-apply</p>
        <p
          class="mf-value mt-1 text-xl font-semibold uppercase"
          :class="autoApply ? 'text-accent' : 'text-dim'"
        >
          {{ autoApply ? 'ON' : 'OFF' }}
        </p>
      </div>
    </section>

    <div class="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:items-start">
      <!-- Preferences hairline panel -->
      <section class="overflow-hidden rounded-[12px] border border-border-subtle bg-surface">
        <div class="border-b border-border-subtle px-4 py-3">
          <p class="mf-label">Auto-saved</p>
          <h2 class="mt-0.5 font-display text-lg font-semibold text-text-primary">Preferences</h2>
        </div>

        <div class="divide-y divide-border-subtle">
          <div class="flex items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p class="text-sm font-medium text-text-primary">Appearance</p>
              <p class="text-xs text-text-secondary">System, light, or dark surface</p>
            </div>
            <ThemeToggle />
          </div>

          <div class="px-4 py-3.5">
            <label class="mf-label mb-1.5 block">Device name</label>
            <input
              v-model="deviceName"
              type="text"
              class="w-full rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2 text-sm text-text-primary focus:border-accent focus:outline-none"
            />
          </div>

          <label class="flex cursor-pointer items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p class="text-sm font-medium text-text-primary">Auto-apply synced wallpapers</p>
              <p class="text-xs text-text-secondary">
                Last-write-wins timestamp when paired devices update
              </p>
            </div>
            <input v-model="autoApply" type="checkbox" class="shrink-0" />
          </label>

          <label
            v-if="store.platform === 'windows'"
            class="flex cursor-pointer items-center justify-between gap-3 px-4 py-3.5"
          >
            <div>
              <p class="text-sm font-medium text-text-primary">Start with Windows</p>
              <p class="text-xs text-text-secondary">
                Opens in the tray, so video wallpapers resume and syncs arrive after a restart
              </p>
            </div>
            <input
              type="checkbox"
              class="shrink-0"
              :checked="startWithWindows"
              @change="toggleStartup"
            />
          </label>

          <div class="px-4 py-3.5">
            <label class="mf-label mb-1.5 block"
              >Wallpaper target (apply &amp; incoming syncs)</label
            >
            <select
              v-model="defaultRemoteTarget"
              class="w-full rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-2 text-sm text-text-primary focus:border-accent focus:outline-none"
            >
              <option value="both">All monitors / Both screens</option>
              <option value="primary">Primary monitor (Desktop)</option>
              <option value="home">Home screen (Android)</option>
              <option value="lock">Lock screen (Android)</option>
            </select>
          </div>

          <div v-if="currentVersion" class="flex items-center justify-between gap-3 px-4 py-3.5">
            <div>
              <p class="text-sm font-medium text-text-primary">MFrame {{ currentVersion }}</p>
              <p class="text-xs text-text-secondary">New versions are found automatically</p>
            </div>
            <button
              type="button"
              :disabled="isChecking"
              class="shrink-0 cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary transition-colors duration-150 hover:border-accent hover:text-accent disabled:opacity-60"
              @click="lookForUpdate"
            >
              {{
                isDownloading ? 'Downloading...' : isChecking ? 'Checking...' : 'Check for updates'
              }}
            </button>
          </div>
        </div>
      </section>

      <!-- Registries hairline panel -->
      <section class="overflow-hidden rounded-[12px] border border-border-subtle bg-surface">
        <div class="flex items-center justify-between border-b border-border-subtle px-4 py-3">
          <div>
            <p class="mf-label">Sources · {{ store.items.length }} frames</p>
            <h2 class="mt-0.5 font-display text-lg font-semibold text-text-primary">Registries</h2>
          </div>
          <button
            type="button"
            class="cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-3 py-1.5 text-xs font-medium text-text-primary transition-colors duration-150 hover:border-accent hover:text-accent"
            @click="handleReloadRegistries"
          >
            Reload all
          </button>
        </div>

        <div
          v-if="registryUrls.length === 0"
          class="border-b border-border-subtle px-4 py-10 text-center text-xs text-text-secondary"
        >
          No registries configured. Add a link below.
        </div>

        <div v-else class="divide-y divide-border-subtle border-b border-border-subtle">
          <div
            v-for="url in registryUrls"
            :key="url"
            class="flex items-center justify-between gap-2 px-4 py-3"
          >
            <div class="min-w-0">
              <p class="truncate font-mono text-xs text-text-primary">{{ url }}</p>
              <p v-if="statusForUrl(url)?.error" class="truncate text-[11px] text-danger">
                {{ statusForUrl(url)?.error }}
              </p>
              <p v-else-if="statusForUrl(url)" class="text-[11px] text-text-muted">
                {{ statusForUrl(url)?.name }} · {{ statusForUrl(url)?.count }} items
              </p>
            </div>

            <button
              type="button"
              aria-label="Remove registry"
              class="shrink-0 cursor-pointer rounded-[8px] border border-border-subtle bg-surface-elevated px-2.5 py-1 text-[11px] font-medium text-danger transition-colors duration-150 hover:bg-danger hover:text-white"
              @click="removeRegistryUrl(url)"
            >
              Remove
            </button>
          </div>
        </div>

        <div class="space-y-2.5 bg-surface-elevated p-4">
          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              v-model="newRegistryUrl"
              type="text"
              placeholder="/store/celebs.json, C:\wallpapers\reg.json, or https://..."
              class="w-full rounded-[8px] border border-border-subtle bg-surface px-3 py-2 font-mono text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none"
              @keyup.enter="addRegistryUrl"
            />
            <button
              type="button"
              class="shrink-0 cursor-pointer rounded-[8px] bg-accent px-4 py-2 text-xs font-semibold text-white transition-opacity duration-150 hover:opacity-90"
              @click="addRegistryUrl"
            >
              Add
            </button>
          </div>

          <p class="text-[11px] text-text-muted">
            Supports bundled paths (<code>/store/celebs.json</code>), remote HTTP(S) URLs, and local
            JSON file paths (<code>C:\...\registry.json</code>,
            <code>/storage/.../registry.json</code>, or <code>file://</code>).
          </p>
        </div>
      </section>
    </div>
  </main>
</template>