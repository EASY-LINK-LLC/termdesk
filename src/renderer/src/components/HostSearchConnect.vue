<script setup lang="ts">
import { ref } from 'vue'
import { X } from '@lucide/vue'
import Input from './ui/Input.vue'
import { shortcutLabel } from '../platform'
import Button from './ui/Button.vue'
const props=defineProps<{modelValue:string;disabled?:boolean;canConnect?:boolean}>()
const emit=defineEmits<{'update:modelValue':[value:string];connect:[];focus:[]}>()
const formElement=ref<HTMLFormElement>()
let composing=false,ignoreEnter=false
function focus(){formElement.value?.querySelector('input')?.focus()}
defineExpose({focus,clear})
function setComposing(value:boolean){composing=value}
function clear(){if(props.disabled)return;emit('update:modelValue','');focus()}
function keyDown(event:KeyboardEvent){
 if(props.disabled)return
 if(event.key==='Escape'&&!event.isComposing&&!composing){event.preventDefault();clear();return}
 if(event.key!=='Enter')return
 if(event.isComposing||composing||event.keyCode===229){ignoreEnter=true;return}
 if(event.repeat){event.preventDefault();ignoreEnter=true;return}
 ignoreEnter=false
}
function keyUp(event:KeyboardEvent){if(event.key==='Enter')ignoreEnter=false}
function submit(){if(!props.disabled&&props.canConnect&&props.modelValue.trim()&&!composing&&!ignoreEnter)emit('connect')}
</script>
<template>
 <form ref="formElement" class="search host-search-connect" role="search" aria-label="搜索主机或快速连接" @submit.prevent="submit">
  <Input :model-value="modelValue" class="host-search-input" label="搜索主机或输入连接地址" placeholder="搜索主机或输入 IP、user@hostname…" autocomplete="off" spellcheck="false" :disabled="disabled" @update:model-value="emit('update:modelValue',$event)" @focus="emit('focus')" @keydown="keyDown" @keyup="keyUp" @compositionstart="setComposing(true)" @compositionend="setComposing(false)"/>
  <div class="host-search-actions">
   <Button v-if="modelValue" variant="ghost" size="icon-sm" class="host-search-clear" aria-label="清空搜索" title="清空搜索" :disabled="disabled" @click="clear"><X/></Button>
   <kbd v-else aria-hidden="true">{{shortcutLabel('K')}}</kbd>
   <Button type="submit" variant="ghost" size="sm" class="host-search-connect-button" aria-label="连接输入的地址" :disabled="disabled||!canConnect||!modelValue.trim()">连接</Button>
  </div>
 </form>
</template>
<style scoped>
.host-search-connect{width:100%;min-width:0;max-width:none;display:flex;align-items:center;gap:4px;box-sizing:border-box;height:40px;padding:4px;background:var(--muted);color:var(--foreground);border:0;border-radius:10px}
.host-search-connect:focus-within{box-shadow:0 0 0 2px var(--ring)}
.host-search-connect :deep(.host-search-input.input){width:auto;min-width:0;flex:1;height:32px;padding:0 10px;background:transparent;color:var(--foreground);border:0;border-radius:6px;outline:none;box-shadow:none;font-size:14px}
.host-search-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}
.host-search-actions kbd{position:static;right:auto;white-space:nowrap;border:0;background:transparent;padding:0 7px;color:var(--muted-foreground);font-size:12px}
.host-search-connect :deep(.host-search-clear.button){width:28px;height:28px;min-height:28px;padding:0;color:var(--muted-foreground)}
.host-search-clear :deep(svg){width:14px;height:14px}
.host-search-connect :deep(.host-search-connect-button.button){height:30px;min-height:30px;padding:0 10px;background:var(--surface);color:var(--foreground);border:0;border-radius:7px;font-size:12px}
.host-search-connect :deep(.host-search-connect-button.button:hover:not(:disabled)){background:var(--card)}
@media(max-width:500px){.host-search-actions kbd{display:none}.host-search-connect :deep(.host-search-input.input){padding-inline:8px}}
@media(pointer:coarse){.host-search-connect{height:48px}.host-search-connect :deep(.host-search-input.input){height:40px;font-size:16px}.host-search-connect :deep(.host-search-clear.button){width:40px;height:40px;min-height:40px}.host-search-connect :deep(.host-search-connect-button.button){height:40px;min-height:40px}}
</style>
