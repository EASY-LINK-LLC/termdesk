<script setup lang="ts">
import { computed, useId, watch } from 'vue'
import { LoaderCircle } from '@lucide/vue'
import { credentialOption, type CredentialMeta } from '../../../shared/vault'
import Button from './ui/Button.vue'
import SearchableSelect from './ui/SearchableSelect.vue'
import { notify } from '../tips'
const props=defineProps<{items:CredentialMeta[];modelValue:string;loading:boolean;available:boolean;error?:string;disabled?:boolean;alternates?:string[]}>()
const emit=defineEmits<{'update:modelValue':[id:string,alternates:string[]];retry:[]}>()
const id=useId()
const missingSelection=computed(()=>Boolean(props.modelValue)&&!props.items.some(item=>item.id===props.modelValue))
const options=computed(()=>[
 ...(props.alternates===undefined?[{value:'',label:'连接时输入'}]:[]),
 ...(missingSelection.value?[{value:props.modelValue,label:'当前凭据暂不可用',disabled:true}]:[]),
 ...props.items.map(item=>({...credentialOption(item),disabled:!props.available})),
])
const status=computed(()=>props.loading?'正在读取已保存凭据…':!props.available?'本地安全存储不可用':'')
watch(()=>props.error,message=>{if(message)notify(message,'error')},{immediate:true})
function choose(value:string,alternates:string[]){
 if(props.loading||props.disabled)return
 if(!value){emit('update:modelValue','',[]);return}
 const item=props.items.find(item=>item.id===value)
 if(props.available&&item)emit('update:modelValue',value,alternates)
}
</script>
<template>
 <div class="host-credential-picker">
  <div class="credential-label"><label :for="id">已保存凭据</label><span v-if="alternates">YubiKey 可多选</span></div>
  <div class="credential-select-control">
   <div class="credential-select-field" :class="{loading}">
    <SearchableSelect :id="id" class="credential-select" :model-value="modelValue" :alternates="alternates" :options="options" label="已保存凭据" :disabled="loading||disabled" :title="status||undefined" :aria-describedby="status?`${id}-status`:undefined" :aria-invalid="Boolean(error)" :aria-busy="loading" @update:model-value="choose"/>
    <LoaderCircle v-if="loading" class="credential-loading" aria-hidden="true"/>
   </div>
   <Button v-if="error" class="credential-retry" size="sm" :disabled="loading||disabled" @click="emit('retry')">重试</Button>
  </div>
  <span v-if="status" :id="`${id}-status`" class="credential-status" role="status">{{status}}</span>
 </div>
</template>
<style scoped>
.host-credential-picker{display:flex;flex-direction:column;gap:7px;min-width:0}
.credential-label{display:flex;align-items:center;gap:8px;font-size:12px}
.credential-label span{font-size:11px;color:var(--muted-foreground)}
.credential-select-control{display:flex;align-items:stretch;gap:8px;min-width:0}
.credential-select-field{position:relative;flex:1;min-width:0}
.credential-select-field :deep(.credential-select){width:100%;min-width:0}
.credential-select-field.loading :deep(.termdesk-select-chevron){visibility:hidden}
.credential-loading{position:absolute;inset-inline-end:12px;top:50%;width:14px;height:14px;margin-top:-7px;color:var(--muted-foreground);pointer-events:none;animation:credential-spin .8s linear infinite}
.credential-status{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.credential-select-control .credential-retry{flex-shrink:0;height:40px;min-height:40px;padding:0 12px}
@keyframes credential-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.credential-loading{animation:none}}
@media(pointer:coarse){.credential-select-control .credential-retry{height:44px;min-height:44px}}
</style>
