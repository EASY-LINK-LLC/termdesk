<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { rdpPortal } from '../../../../../prototypes/rdp/renderer/controlsWindow'
import { tipIcons } from '../../feedback'
import { dismissTip, notify, pauseTip, resumeTip, tips, type TipTone } from '../../tips'

const props = defineProps<{ status?: { message: string; tone: TipTone } }>()
watch(() => props.status, (status, _, onCleanup) => {
  if (!status || tips.value.some(tip => tip.message === status.message)) return
  notify(status.message, status.tone)
  const id = tips.value.at(-1)?.id
  if (id) onCleanup(() => dismissTip(id))
}, { immediate: true })

function escape(event: KeyboardEvent) {
  const latest = tips.value.at(-1)
  if (!latest || event.key !== 'Escape' || event.isComposing || document.documentElement.classList.contains('termdesk-security-blocked')) return
  event.preventDefault()
  event.stopImmediatePropagation()
  dismissTip(latest.id)
}
onMounted(() => window.addEventListener('keydown', escape, true))
onBeforeUnmount(() => window.removeEventListener('keydown', escape, true))
</script>

<template>
  <Teleport :to="rdpPortal || 'body'">
    <div class="tips-stack" aria-label="操作提示">
      <div v-for="tip in tips" :key="tip.id + ':' + tip.message"
        class="operation-tip feedback-tip" :class="tip.tone" :data-tone="tip.tone"
        :role="tip.tone === 'error' ? 'alert' : 'status'" aria-atomic="true"
        @pointerdown.prevent.stop @click.stop="dismissTip(tip.id)"
        @pointerenter="pauseTip(tip.id)" @pointerleave="resumeTip(tip.id)">
        <svg viewBox="0 0 24 24" aria-hidden="true" v-html="tipIcons[tip.tone]" />
        <span class="tip-message">{{ tip.message }}</span>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.tips-stack {
  position: fixed;
  inset: 50% auto auto 50%;
  transform: translate(-50%, -50%);
  z-index: 2147483645;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-height: 90vh;
  pointer-events: none;
}
.operation-tip { flex-shrink: 1; min-height: 0; }
</style>
