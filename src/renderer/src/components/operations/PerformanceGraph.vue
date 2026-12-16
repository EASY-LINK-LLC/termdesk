<script setup lang="ts">
import { computed } from 'vue'
import { historySeconds, type measurements } from '../../../../shared/machinePerformance'

type Series = 'cpu' | 'memory' | 'received' | 'sent'
const props = defineProps<{ points: ReturnType<typeof measurements>; series: Series[] }>()
const lines = computed(() => {
  const end = props.points.at(-1)?.time ?? 0
  const max = props.series.includes('received')
    ? Math.max(1, ...props.points.flatMap(p => [p.received ?? 0, p.sent ?? 0])) * 1.08
    : 100
  return props.series.map(key => {
    let path = '', area = '', segment = '', first = 0, last = 0
    function finish() {
      if (!segment) return
      path += segment
      area += segment + 'L' + last + ' 60L' + first + ' 60Z'
      segment = ''
    }
    for (const point of props.points) {
      const value = point[key]
      if (value === undefined) { finish(); continue }
      last = 300 * (1 - (end - point.time) / historySeconds)
      if (!segment) first = last
      segment += (segment ? 'L' : 'M') + last + ' ' + (60 - 60 * value / max)
    }
    finish()
    const current = props.points.at(-1)?.[key]
    return { key, path, area, y: current === undefined ? undefined : 100 * (1 - current / max) }
  })
})
</script>

<template>
  <div class="graph" aria-hidden="true">
    <svg viewBox="0 0 300 60" preserveAspectRatio="none">
      <path d="M0 0H300 M0 30H300 M0 60H300 M75 0V60 M150 0V60 M225 0V60" class="grid"/>
      <g v-for="line in lines" :key="line.key" :class="line.key">
        <path v-if="line.key !== 'sent'" :d="line.area" fill="currentColor" opacity=".12"/>
        <path :d="line.path" class="trace" :stroke-dasharray="line.key === 'sent' ? '5 3' : undefined"/>
      </g>
    </svg>
    <template v-for="line in lines" :key="line.key">
      <i v-if="line.y !== undefined" :class="line.key" :style="{top:line.y+'%'}"/>
    </template>
  </div>
</template>

<style scoped>
.graph { height:64px; position:relative; margin:12px 3px 4px; }
svg { width:100%; height:100%; overflow:visible; display:block }
path { vector-effect:non-scaling-stroke }
.grid { fill:none; stroke:var(--toolbar-divider); stroke-width:1 }
.trace { stroke:currentColor; stroke-width:2; stroke-linejoin:round; stroke-linecap:round; fill:none }
.cpu,.received { color:var(--blue) }
.memory,.sent { color:var(--teal) }
i { position:absolute; right:-3px; width:6px; height:6px; border-radius:50%; background:currentColor; transform:translateY(-50%) }
</style>
