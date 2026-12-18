<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Check, ChevronDown, Fingerprint, KeyRound, LockKeyhole } from '@lucide/vue'
import {
  ComboboxRoot, ComboboxAnchor, ComboboxTrigger, ComboboxPortal, ComboboxContent,
  ComboboxInput, ComboboxViewport, ComboboxItem, ComboboxItemIndicator, ComboboxEmpty,
} from 'reka-ui'
import { securityPreview, securityState } from '../../security'

defineOptions({inheritAttrs:false})
const props=defineProps<{
  modelValue:string
  options:{value:string;label:string;description?:string;kind?:"key"|"password"|"fido";disabled?:boolean}[]
  label:string
  disabled?:boolean
}>()
const emit=defineEmits<{'update:modelValue':[value:string]}>()
const open=ref(false)
const query=ref('')
const anchor=ref<HTMLDivElement>()
const unavailable=computed(()=>props.disabled||(!securityPreview&&securityState.locked))
const selected=computed(()=>props.options.find(option=>option.value===props.modelValue))
const icons={key:KeyRound,password:LockKeyhole,fido:Fingerprint}
const prefix='option:'
watch(unavailable,value=>{if(value)open.value=false},{flush:'sync'})
watch(open,async expanded=>{
  if(expanded)return
  query.value=''
  await nextTick()
  const field=anchor.value?.querySelector('input')
  if(field && field===document.activeElement)field.select()
})
function choose(value:unknown){
  if(unavailable.value||typeof value!=='string'||!value.startsWith(prefix))return
  const option=props.options.find(item=>item.value===value.slice(prefix.length))
  if(option&&!option.disabled)emit('update:modelValue',option.value)
}
</script>
<template>
 <ComboboxRoot v-model:open="open" :model-value="prefix+modelValue" :disabled="unavailable" open-on-click open-on-focus :reset-search-term-on-select="false" :reset-search-term-on-blur="false" @update:model-value="choose">
  <ComboboxAnchor as-child>
   <div ref="anchor" class="searchable-field" :class="{'has-kind':selected?.kind && !open}">
    <component v-if="selected?.kind && !open" :is="icons[selected.kind]" class="selected-kind" aria-hidden="true"/>
    <ComboboxInput v-bind="$attrs" class="input searchable-input" :aria-label="label"
     :model-value="open?query:(selected?.label||label)" @update:model-value="query=$event"
     :placeholder="open?'搜索名称、账号或类型':label" :disabled="unavailable" :spellcheck="false"
     @keydown.enter="!$event.isComposing && $event.preventDefault()" autocorrect="off" autocapitalize="off" />
    <ComboboxTrigger class="searchable-toggle" :aria-label="'展开'+label" @mousedown.prevent>
     <ChevronDown class="termdesk-select-chevron" aria-hidden="true"/>
    </ComboboxTrigger>
   </div>
  </ComboboxAnchor>
  <ComboboxPortal>
   <ComboboxContent class="termdesk-select-content searchable-content" position="popper" side="bottom" align="start" :side-offset="6" :collision-padding="8" :hide-when-empty="false">
    <ComboboxViewport class="searchable-options">
     <ComboboxItem v-for="option in options" :key="option.value" class="termdesk-select-item" :value="prefix+option.value" :disabled="option.disabled" :text-value="option.description||option.label" :aria-label="option.description||option.label" :title="option.description||option.label">
      <component v-if="option.kind" :is="icons[option.kind]" class="credential-kind" aria-hidden="true"/>
      <span class="termdesk-select-item-label">{{option.label}}</span><ComboboxItemIndicator class="termdesk-select-indicator"><Check aria-hidden="true"/></ComboboxItemIndicator>
     </ComboboxItem>
     <ComboboxEmpty class="searchable-empty">没有匹配的凭据</ComboboxEmpty>
    </ComboboxViewport>
   </ComboboxContent>
  </ComboboxPortal>
 </ComboboxRoot>
</template>
<style scoped>
.searchable-field{position:relative;min-width:0}
.searchable-input.input{width:100%;padding-inline-end:38px;text-overflow:ellipsis}
.selected-kind,.credential-kind{width:15px;height:15px;flex:none;color:var(--muted-foreground)}
.selected-kind{position:absolute;left:12px;top:50%;transform:translateY(-50%);pointer-events:none}
.has-kind .searchable-input{padding-inline-start:36px}
.searchable-toggle{position:absolute;inset-inline-end:1px;top:1px;bottom:1px;width:34px;display:grid;place-items:center;background:transparent;border:0;border-radius:inherit;color:var(--muted-foreground)}
.searchable-toggle:hover:not(:disabled){color:var(--foreground)}
.searchable-toggle>svg{width:14px;height:14px}
:global(.termdesk-select-content.searchable-content){width:var(--reka-combobox-trigger-width);max-height:min(320px,var(--reka-combobox-content-available-height));max-width:var(--reka-combobox-content-available-width)}
.searchable-options{min-height:0;overflow-y:auto;overscroll-behavior:contain}
.searchable-empty{padding:10px;color:var(--muted-foreground)}
</style>
