<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue'

const props = withDefaults(defineProps<{side?: 'left' | 'right'; collapsed?: boolean}>(), {side: 'left'})
const right = props.side === 'right'
const preference = 'termdesk-sidebar-width'
const minimum = right ? 260 : 160
const viewport = ref(window.innerWidth)
const maximum = computed(() => Math.max(minimum, right ? viewport.value - 330 : Math.floor(viewport.value / 2)))
const defaultWidth = computed(() => right
  ? Math.min(300, Math.max(minimum, viewport.value * 0.22))
  : viewport.value <= 900 ? 185 : 208)
const preferred = ref<number>()
if (!right) {
  try {
    const stored = Number(sessionStorage.getItem(preference))
    if (Number.isSafeInteger(stored) && stored >= minimum) preferred.value = stored
  } catch { /* Width can still be changed for this session. */ }
}

function clamp(value: number) { return Math.min(maximum.value, Math.max(minimum, Math.round(value))) }
const width = computed(() => clamp(preferred.value ?? defaultWidth.value))
function remember() {
  if (right || preferred.value === undefined) return
  try { sessionStorage.setItem(preference, String(preferred.value)) } catch { /* Keep the width in memory if session storage is unavailable. */ }
}

const handle = ref<HTMLElement>()
let drag: { id: number; x: number; width: number } | undefined
function start(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || !handle.value) return
  handle.value.setPointerCapture(event.pointerId)
  drag = { id: event.pointerId, x: event.clientX, width: width.value }
}
function move(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return
  const delta = event.clientX - drag.x
  preferred.value = clamp(drag.width + (right ? -delta : delta))
}
function finish() {
  if (!drag) return
  const { id } = drag
  drag = undefined
  if (handle.value?.hasPointerCapture(id)) handle.value.releasePointerCapture(id)
  remember()
}
function endPointer(event: PointerEvent) { if (drag?.id === event.pointerId) finish() }
function keydown(event: KeyboardEvent) {
  const step = (event.shiftKey ? 32 : 8) * (right ? -1 : 1)
  if (event.key === 'ArrowLeft') preferred.value = clamp(width.value - step)
  else if (event.key === 'ArrowRight') preferred.value = clamp(width.value + step)
  else if (event.key === 'Home') preferred.value = minimum
  else if (event.key === 'End') preferred.value = maximum.value
  else return
  event.preventDefault()
  remember()
}
function resize() { viewport.value = window.innerWidth }
onMounted(() => { window.addEventListener('resize', resize); window.addEventListener('blur', finish) })
onBeforeUnmount(() => { finish(); window.removeEventListener('resize', resize); window.removeEventListener('blur', finish) })
</script>

<template>
  <aside :class="right ? 'terminal-tools' : 'sidebar'" :inert="collapsed"
    :style="{width:width+'px', marginLeft:collapsed ? -width+'px' : undefined}">
    <slot/>
    <div ref="handle" class="sidebar-resizer" role="separator" :aria-label="right ? '调整终端工具栏宽度' : '调整左侧栏宽度'" title="拖动调整侧栏宽度"
      aria-orientation="vertical" :aria-valuemin="minimum" :aria-valuemax="maximum" :aria-valuenow="width"
      tabindex="0" @pointerdown="start" @pointermove="move" @pointerup="endPointer" @pointercancel="endPointer"
      @lostpointercapture="endPointer" @keydown="keydown"/>
  </aside>
</template>

<style scoped>
.sidebar,.terminal-tools{position:relative}
.sidebar[inert]{visibility:hidden}
@media (prefers-reduced-motion:no-preference){
  .sidebar{transition:margin-left .18s ease-out}
  .sidebar[inert]{transition:margin-left .18s ease-out,visibility 0s .18s}
}
.sidebar-resizer{position:absolute;inset-block:0;inset-inline-end:-4px;width:8px;z-index:1;cursor:col-resize;touch-action:none;user-select:none;-webkit-app-region:no-drag}
.terminal-tools>.sidebar-resizer{inset-inline:0 auto}
.sidebar-resizer::after{content:'';position:absolute;inset-block:0;left:3px;width:2px}
.sidebar-resizer:hover::after,.sidebar-resizer:active::after,.sidebar-resizer:focus-visible::after{background:var(--primary)}
</style>
