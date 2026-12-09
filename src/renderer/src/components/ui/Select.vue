<script setup lang="ts">
import { Check, ChevronDown, ChevronUp } from '@lucide/vue'
import { computed, ref, watch } from 'vue'
import { securityState, securityPreview } from '../../security'
import {
  SelectRoot, SelectTrigger, SelectValue, SelectIcon, SelectPortal, SelectContent,
  SelectViewport, SelectItem, SelectItemText, SelectItemIndicator,
  SelectScrollUpButton, SelectScrollDownButton,
} from 'reka-ui'

defineOptions({ inheritAttrs: false })
const props = withDefaults(defineProps<{
  modelValue?: string
  wideMenu?: boolean
  selectedValues?: string[]
  placeholder?: string
  options: { value: string; label: string; disabled?: boolean }[]
  label: string
  disabled?: boolean
}>(), { disabled: false })
const emit = defineEmits<{ opened: []; 'update:modelValue': [value: string]; 'update:selectedValues': [values: string[]] }>()
const open = ref(false)
watch(open, value => { if (value) emit('opened') })
const locked = computed(() => !securityPreview && securityState.locked)
watch(locked, value => { if (value) open.value = false }, { flush: 'sync' })
// Reka reserves an empty item value; prefixing also supports empty string options.
const optionPrefix = 'option:'
const selection = computed(() => props.selectedValues?.map(value => optionPrefix + value) ?? optionPrefix + (props.modelValue ?? ''))
function update(value: unknown) {
  if (props.selectedValues !== undefined) {
    if (props.disabled || locked.value || !Array.isArray(value)) return
    const options = new Map(props.options.map(option => [optionPrefix + option.value, option.value]))
    if (value.every(item => options.has(item))) emit('update:selectedValues', value.map(item => options.get(item)!))
    return
  }
  if (props.disabled || locked.value || typeof value !== 'string' || !value.startsWith(optionPrefix)) return
  const selected = value.slice(optionPrefix.length)
  const option = props.options.find(option => option.value === selected)
  if (option && !option.disabled) emit('update:modelValue', selected)
}
</script>

<template>
  <SelectRoot v-model:open="open" :multiple="selectedValues !== undefined" :model-value="selection" :disabled="disabled || locked" @update:model-value="update">
    <SelectTrigger v-bind="$attrs" type="button" class="input termdesk-select-trigger" :aria-label="label" :disabled="disabled || locked">
      <slot name="value"><SelectValue class="termdesk-select-value" :placeholder="placeholder ?? label" /></slot>
      <SelectIcon as-child><ChevronDown class="termdesk-select-chevron" aria-hidden="true" /></SelectIcon>
    </SelectTrigger>
    <SelectPortal>
      <SelectContent class="termdesk-select-content" :class="{ 'termdesk-select-wide': wideMenu }" position="popper" side="bottom" :align="wideMenu ? 'end' : 'start'" :side-offset="6" :avoid-collisions="true" :collision-padding="8" @close-auto-focus="locked && $event.preventDefault()">
        <SelectScrollUpButton class="termdesk-select-scroll" aria-label="向上滚动选项"><ChevronUp aria-hidden="true" /></SelectScrollUpButton>
        <SelectViewport class="termdesk-select-viewport">
          <slot v-if="!options.length" name="empty" />
          <SelectItem v-for="option in options" :key="option.value" class="termdesk-select-item" :value="optionPrefix + option.value" :disabled="option.disabled" :text-value="option.label" :title="option.label">
            <SelectItemText class="termdesk-select-item-label">{{ option.label }}</SelectItemText>
            <SelectItemIndicator class="termdesk-select-indicator"><Check aria-hidden="true" /></SelectItemIndicator>
          </SelectItem>
        </SelectViewport>
        <SelectScrollDownButton class="termdesk-select-scroll" aria-label="向下滚动选项"><ChevronDown aria-hidden="true" /></SelectScrollDownButton>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>

<style scoped>
.termdesk-select-trigger.input{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;box-sizing:border-box;padding-inline:12px;text-align:left;cursor:pointer}
.termdesk-select-trigger.input[data-state="open"]{border-color:var(--ring)}
.termdesk-select-trigger.input:disabled{cursor:not-allowed}
.termdesk-select-value{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.termdesk-select-chevron{display:block;align-self:center;flex-shrink:0;width:14px;height:14px;color:var(--muted-foreground);pointer-events:none}
/* Reka forwards scoped attributes to the Popper wrapper, not these portal nodes. */
:global(.termdesk-select-content){position:relative;z-index:90;display:flex;flex-direction:column;width:var(--reka-select-trigger-width);min-width:0;max-width:min(calc(100vw - 16px),var(--reka-select-content-available-width,calc(100vw - 16px)));max-height:min(320px,var(--reka-select-content-available-height,calc(100dvh - 16px)));overflow:hidden;box-sizing:border-box;padding:5px;border:1px solid var(--popover-border,var(--border));border-radius:10px;background:var(--popover,var(--card));color:var(--popover-foreground,var(--foreground));box-shadow:var(--popover-shadow,0 10px 34px color-mix(in srgb,var(--background) 65%,transparent));outline:none;font-size:12px}
:global(.termdesk-select-content .termdesk-select-viewport){min-height:0;max-width:100%;overscroll-behavior:contain}
.termdesk-select-trigger.input{font-family:var(--font-ui);font-weight:400;line-height:18px}
:global(.termdesk-select-content){font-family:var(--font-ui);font-weight:400;line-height:18px;color:var(--foreground)}
:global(.termdesk-select-content .termdesk-select-item){position:relative;display:flex;align-items:center;gap:12px;min-width:0;min-height:34px;padding:7px 30px 7px 10px;border-radius:6px;outline:none;cursor:pointer;user-select:none}
:global(.termdesk-select-content .termdesk-select-item[data-highlighted]){background:var(--menu-hover,var(--muted));color:var(--foreground);font-weight:400}
:global(.termdesk-select-content .termdesk-select-item[data-state="checked"]){color:var(--foreground);font-weight:400}
:global(.termdesk-select-content .termdesk-select-item[data-disabled]){opacity:.45;cursor:not-allowed}
:global(.termdesk-select-content .termdesk-select-item-label){min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
:global(.termdesk-select-content.termdesk-select-wide) { width:264px; }
:global(.termdesk-select-wide .termdesk-select-item-label) { white-space:normal; overflow-wrap:anywhere; }
:global(.termdesk-select-content .termdesk-select-item),:global(.termdesk-select-content .termdesk-select-item-label){font:inherit;color:inherit}
:global(.termdesk-select-content .termdesk-select-indicator){position:absolute;right:8px;display:grid;place-items:center;width:16px;height:16px;color:var(--muted-foreground)}
:global(.termdesk-select-content .termdesk-select-indicator>svg),:global(.termdesk-select-content .termdesk-select-scroll>svg){width:14px;height:14px}
:global(.termdesk-select-content .termdesk-select-scroll){display:flex;align-items:center;justify-content:center;flex-shrink:0;min-height:22px;color:var(--muted-foreground);cursor:default}
@media(pointer:coarse){.termdesk-select-trigger.input{min-height:44px;font-size:16px}:global(.termdesk-select-content .termdesk-select-item){min-height:44px;font-size:14px}:global(.termdesk-select-content .termdesk-select-scroll){min-height:32px}}
</style>
