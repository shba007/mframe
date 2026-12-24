<script setup lang="ts">
import { computed } from 'vue'
import { iconMaskUrl } from '@/utils/collectionIcon'

const props = defineProps<{ svg?: string | null }>()
const mask = computed(() => iconMaskUrl(props.svg))
</script>

<template>
  <span
    class="h-3.5 w-3.5 shrink-0 bg-current [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]"
    :style="{ maskImage: mask, WebkitMaskImage: mask }"
    aria-hidden="true"
  />
</template>