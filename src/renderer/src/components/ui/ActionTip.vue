<script setup lang="ts">
import {onDeactivated, ref} from 'vue'
import {TooltipContent, TooltipPortal, TooltipRoot, TooltipTrigger, injectTooltipProviderContext} from 'reka-ui'
import {securityState, securityPreview} from '../../security'

defineProps<{label:string}>()
const provider=injectTooltipProviderContext(null)
const open=ref(false)
onDeactivated(()=>{open.value=false})
</script>

<template>
  <TooltipRoot v-if="provider" v-model:open="open">
    <TooltipTrigger as-child><slot/></TooltipTrigger>
    <TooltipPortal v-if="open && (securityPreview || !securityState.locked)">
      <TooltipContent class="action-tip" side="top" :side-offset="6" :collision-padding="8"
        :aria-label="label" hide-when-detached>
        <span aria-hidden="true">{{label}}</span>
      </TooltipContent>
    </TooltipPortal>
  </TooltipRoot>
  <slot v-else/>
</template>

<style scoped>
:global(.action-tip) {
  z-index: 110;
  pointer-events: none;
  max-width: min(280px, calc(100vw - 16px));
  padding: 5px 9px;
  border: 1px solid var(--popover-border, var(--border));
  border-radius: 7px;
  background: var(--popover, var(--card));
  color: var(--popover-foreground, var(--foreground));
  box-shadow: var(--popover-shadow, 0 4px 16px rgb(0 0 0 / 20%));
  font-size: 12px;
  line-height: 18px;
}
</style>
