<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref} from 'vue'
import {ArrowUp,ArrowDown} from '@lucide/vue'
import {NetworkRates,formatRate} from '../../../../shared/networkRates'
import type { NetworkSample } from '../../../../shared/operations'
import ToolHeader from './ToolHeader.vue'
import Select from '../ui/Select.vue'
import {read,errorText} from './client'
const props=defineProps<{session:string;title:string}>()
const emit=defineEmits<{back:[]}>()
const loading=ref(false)
const sample=ref<NetworkSample>(),name=ref(''),error=ref(''),since=ref(''),result=ref<ReturnType<NetworkRates['update']>>()
let rates=new NetworkRates(),timer:ReturnType<typeof setTimeout>,disposed=false
const options=computed(()=>(sample.value?.interfaces??[]).map(i=>({value:i.name,label:i.name+(i.name===sample.value?.defaultName?' · 默认出口':'')})))
function reset(){rates=new NetworkRates();result.value=undefined;since.value=''}
function select(value:string){name.value=value;reset()}
function measure(value:NetworkSample){result.value=rates.update(value,name.value);if(result.value.elapsed===0)since.value=new Date().toLocaleTimeString('zh-CN',{hour12:false})}
async function poll(){
  if(loading.value || disposed)return
  clearTimeout(timer)
  loading.value=true
  const start=performance.now()
  try{
    const value=await read(props.session,'network')
    if(disposed)return
    sample.value=value
    if(!value.interfaces.some(i=>i.name===name.value)){
      reset()
      name.value=value.interfaces.find(i=>i.name===value.defaultName)?.name??value.interfaces.find(i=>i.name!=='lo')?.name??value.interfaces[0]?.name??''
    }
    measure(value);error.value=''
  }catch(e){if(!disposed){error.value=errorText(e);reset()}}
  finally{loading.value=false;if(!disposed)timer=setTimeout(poll,error.value?3000:Math.max(0,1000-(performance.now()-start)))}
}
onMounted(poll);onBeforeUnmount(()=>{disposed=true;clearTimeout(timer)})
</script>
<template>
 <ToolHeader :title="title" refresh-label="刷新网络数据" :refreshing="loading" @back="emit('back')" @refresh="poll"/>
 <label class="op-field">网卡<Select :model-value="name" :options="options" label="选择网卡" @update:model-value="select"/></label>
 <p v-if="error" class="op-error" role="status">{{error}}</p>
 <div class="op-caption"><span>本次观测始于 {{since||'—'}}</span><span>已观测 {{Math.floor(result?.elapsed??0)}} 秒</span></div>
 <div class="op-box net-table"><table><thead><tr><th>方向</th><th class="live">实时速率</th><th>平均速率</th><th>峰值速率</th></tr></thead><tbody>
 <tr v-for="(label,i) in ['上传','下载']" :key="label"><th><component :is="i?ArrowDown:ArrowUp"/>{{label}}</th><td v-for="key in (['live','average','peak'] as const)" :key="key" :class="{live:key==='live'}">{{result?.rows[i]?formatRate(result.rows[i][key]):'—'}}</td></tr>
 </tbody></table></div><p class="op-note">实时速率约每秒更新一次。平均和峰值从本次观测开始计算。</p>
</template>
