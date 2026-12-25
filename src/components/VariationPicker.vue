<script setup lang="ts">
import { computed } from 'vue'
import { change, options, pick, type Option } from '@/utils/variations'
import type { VariationChoice, WallpaperItem } from '@/types/app'

/** One row of chips per way in which versions of a wallpaper differ. */
const props = defineProps<{
  item: WallpaperItem
  /** The shape that "Auto" stands for. */
  ratio: number
}>()
const choice = defineModel<VariationChoice>({ required: true })

const now = computed(() => pick(props.item, props.ratio, choice.value))
const auto = computed(() => pick(props.item, props.ratio, { ...choice.value, aspect: null }).aspect)

const rows = computed(() => {
  const all = options(props.item, props.ratio, choice.value)
  const automatic: Option = { value: '', label: `Auto · ${auto.value}`, exists: true, moves: false }
  const fixed = choice.value.aspect === now.value.aspect ? now.value.aspect : ''
  return [
    { key: 'motion' as const, name: 'Motion', chips: all.motion, selected: now.value.motion },
    { key: 'style' as const, name: 'Style', chips: all.style, selected: now.value.style },
    { key: 'aspect' as const, name: 'Shape', chips: [automatic, ...all.aspect], selected: fixed },
  ]
})

function choose(key: 'motion' | 'style' | 'aspect', value: string) {
  choice.value = change(props.item, props.ratio, choice.value, key, value)
}

function hint(chip: Option) {
  if (!chip.exists) return 'This wallpaper has no such version'
  return chip.moves ? 'Also changes another setting' : undefined
}
</script>

<template>
  <div class="space-y-3 border-t border-border-subtle px-5 py-4">
    <p class="mf-label">Variations</p>
    <div
      v-for="row in rows"
      :key="row.key"
      role="group"
      :aria-label="row.name"
      class="flex items-start gap-3"
    >
      <p class="w-11 shrink-0 pt-1.5 text-[11px] text-text-secondary">{{ row.name }}</p>
      <div class="flex min-w-0 flex-wrap gap-1.5">
        <button
          v-for="chip in row.chips"
          :key="chip.value"
          type="button"
          :disabled="!chip.exists"
          :aria-pressed="chip.value === row.selected"
          :title="hint(chip)"
          class="cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium tabular-nums transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-40"
          :class="[
            chip.value === row.selected
              ? 'border-accent bg-accent text-white'
              : 'border-border-subtle bg-surface-elevated text-text-primary enabled:hover:border-accent',
            { 'border-dashed': chip.exists && chip.moves },
          ]"
          @click="choose(row.key, chip.value)"
        >
          {{ chip.label }}
        </button>
      </div>
    </div>
  </div>
</template>