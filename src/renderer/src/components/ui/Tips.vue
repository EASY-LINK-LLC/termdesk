<script setup lang="ts">
import { computed } from 'vue'
import { Check, CircleAlert, Info, X } from '@lucide/vue'
import { dismissTip, tips, type TipTone } from '../../tips'
import Button from './Button.vue'

const props = defineProps<{ status?: { message: string; tone: TipTone } }>()
const visibleTips = computed(() => [
  ...tips.value,
  ...(props.status && !tips.value.some(tip => tip.message === props.status!.message)
    ? [{ id: 0, ...props.status }] : []),
])
</script>

<template>
  <Teleport to="body">
    <div class="tips-stack" aria-label="操作提示" aria-live="polite" aria-atomic="false">
      <div v-for="tip in visibleTips" :key="tip.id + ':' + tip.message" class="operation-tip" :class="tip.tone" role="status" aria-live="polite" aria-atomic="true">
        <CircleAlert v-if="tip.tone === 'error'" class="tip-icon" aria-hidden="true" />
        <Check v-else-if="tip.tone === 'success'" class="tip-icon" aria-hidden="true" />
        <Info v-else class="tip-icon" aria-hidden="true" />
        <span class="tip-message">{{ tip.message }}</span>
        <Button v-if="tip.id" class="tip-dismiss" variant="ghost" size="icon-sm" aria-label="关闭此提示" @pointerdown.prevent @click="dismissTip(tip.id)"><X aria-hidden="true" /></Button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.tips-stack{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:100;display:flex;flex-direction:column;align-items:center;gap:8px;width:min(520px,calc(100vw - 32px));pointer-events:none}
.operation-tip{display:flex;align-items:flex-start;gap:10px;max-width:100%;min-width:0;padding:12px 14px;border:1px solid var(--border);border-radius:9px;background:var(--card);color:var(--foreground);box-shadow:0 8px 30px var(--overlay);font-size:12px;line-height:20px;pointer-events:auto}
.tip-icon{width:16px;height:16px;margin-top:2px;flex-shrink:0;color:var(--primary)}
.success .tip-icon{color:var(--success)}.error .tip-icon{color:var(--destructive)}
.tip-message{min-width:0;max-height:120px;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap}
.tips-stack .tip-dismiss{flex-shrink:0;width:24px;height:24px;min-height:24px;margin:-2px -4px -2px 0;color:var(--muted-foreground)}
.tips-stack .tip-dismiss :deep(svg){width:14px;height:14px}
@media(pointer:coarse){.tips-stack .tip-dismiss{width:44px;height:44px;min-height:44px;margin:-12px -12px -12px 0}}
</style>
