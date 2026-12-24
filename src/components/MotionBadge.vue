<script setup lang="ts">
/** Says whether a wallpaper moves. Quiet on purpose: still ones are the fainter of the two. */
defineProps<{ live: boolean }>()
</script>

<template>
  <span
    data-testid="motion-badge"
    class="pointer-events-none flex items-center gap-1 rounded-full px-2 py-0.5 font-display text-[10px] font-semibold uppercase tracking-[0.08em]"
    :class="live ? 'bg-black/55 text-white' : 'bg-black/35 text-white/70'"
    :title="live ? 'Live wallpaper: moves on Windows and Android' : 'Static wallpaper'"
  >
    <span v-if="live" aria-hidden="true" class="h-1.5 w-1.5 rounded-full bg-accent" />
    {{ live ? 'Live' : 'Static' }}
  </span>
</template>