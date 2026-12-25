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
  alternates?:string[]
  options:{value:string;label:string;description?:string;kind?:"key"|"password"|"fido";username?:string;fingerprint?:string;disabled?:boolean}[]
  label:string
  title?:string
  disabled?:boolean
}>()
const emit=defineEmits<{'update:modelValue':[value:string,alternates:string[]]}>()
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
const selectedIds=computed(()=>!props.modelValue&&!selected.value?[]:[props.modelValue,...props.alternates??[]])
const selections=computed(()=>selectedIds.value.map(id=>props.options.find(option=>option.value===id)))
const summary=computed(()=>selections.value.map(option=>option?.label??'当前凭据暂不可用').join('、'))
const showKeys=computed(()=>open.value&&!query.value&&!!selected.value&&multi(selected.value))
type Option=typeof props.options[number]
function multi(option:Option){
  return props.alternates!==undefined && option.kind==='fido'
}
function duplicate(option:Option){
  return multi(option) && !!option.fingerprint && !selectedIds.value.includes(option.value) &&
    selections.value.some(item=>item?.fingerprint===option.fingerprint)
}
function choose(option:Option){
  if(unavailable.value||option.disabled||duplicate(option))return
  const ids=selectedIds.value
  const next=!multi(option)?[option.value]:ids.includes(option.value)
    ? ids.filter(id=>id!==option.value) : [...ids,option.value]
  emit('update:modelValue',next[0]??'',next.slice(1))
  if(!multi(option))open.value=false
  else {
    const field=anchor.value?.querySelector('input')
    field?.focus({preventScroll:true})
    if(field&&query.value){
      // Clear both the controlled query and Reka's internal list filter.
      field.value=''
      field.dispatchEvent(new Event('input',{bubbles:true}))
    }
  }
}
</script>
<template>
 <ComboboxRoot v-model:open="open" :multiple="alternates!==undefined" :model-value="alternates===undefined?prefix+modelValue:selectedIds.map(id=>prefix+id)" :disabled="unavailable" open-on-click open-on-focus :reset-search-term-on-select="false" :reset-search-term-on-blur="false">
  <ComboboxAnchor as-child>
   <div ref="anchor" class="searchable-field" :class="{'has-kind':selected?.kind && (!open||showKeys),'has-count':selectedIds.length>1}">
    <component v-if="selected?.kind && (!open||showKeys)" :is="icons[selected.kind]" class="selected-kind" aria-hidden="true"/>
    <ComboboxInput v-bind="$attrs" class="input searchable-input" :title="selectedIds.length>1?summary:title" :aria-label="label"
     :model-value="open?query:summary" @update:model-value="query=$event"
     :placeholder="showKeys?summary:open?'搜索名称、账号或类型':!modelValue&&!selected?'请选择 YubiKey FIDO2':label" :disabled="unavailable" :spellcheck="false"
     @keydown.enter="!$event.isComposing && $event.preventDefault()" autocorrect="off" autocapitalize="off" />
    <span v-if="selectedIds.length>1" class="key-count">已选 {{selectedIds.length}} 把</span>
    <ComboboxTrigger class="searchable-toggle" :aria-label="'展开'+label" @mousedown.prevent>
     <ChevronDown class="termdesk-select-chevron" aria-hidden="true"/>
    </ComboboxTrigger>
   </div>
  </ComboboxAnchor>
  <ComboboxPortal>
   <ComboboxContent class="termdesk-select-content searchable-content" position="popper" side="bottom" align="start" :side-offset="6" :collision-padding="8" :hide-when-empty="false">
    <ComboboxViewport class="searchable-options">
     <ComboboxItem v-for="option in options" :key="option.value" class="termdesk-select-item" :value="prefix+option.value" :disabled="option.disabled||duplicate(option)" :aria-disabled="option.disabled||duplicate(option)" @select.prevent="choose(option)" :text-value="option.description||option.label" :aria-label="option.description||option.label" :title="option.description||option.label">
      <component v-if="option.kind" :is="icons[option.kind]" class="credential-kind" aria-hidden="true"/>
      <span class="termdesk-select-item-label">{{option.label}}</span><small v-if="duplicate(option)">公钥已选</small>
      <ComboboxItemIndicator class="termdesk-select-indicator"><Check aria-hidden="true"/></ComboboxItemIndicator>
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
.has-kind .searchable-input::placeholder{color:var(--foreground)}
.has-count .searchable-input{padding-inline-end:110px}
.key-count{position:absolute;right:36px;top:50%;transform:translateY(-50%);font-size:11px;color:var(--muted-foreground);pointer-events:none}
.searchable-options small{color:var(--muted-foreground);white-space:nowrap}
.searchable-toggle{position:absolute;inset-inline-end:1px;top:1px;bottom:1px;width:34px;display:grid;place-items:center;background:transparent;border:0;border-radius:inherit;color:var(--muted-foreground)}
.searchable-toggle:hover:not(:disabled){color:var(--foreground)}
.searchable-toggle>svg{width:14px;height:14px}
:global(.termdesk-select-content.searchable-content){width:var(--reka-combobox-trigger-width);max-height:min(320px,var(--reka-combobox-content-available-height));max-width:var(--reka-combobox-content-available-width)}
.searchable-options{min-height:0;overflow-y:auto;overscroll-behavior:contain}
.searchable-empty{padding:10px;color:var(--muted-foreground)}
</style>
