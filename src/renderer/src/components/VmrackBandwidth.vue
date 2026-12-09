<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {trafficBandwidth,trafficRange} from '../../../shared/vmrackBandwidth'
import VmrackBandwidthControl from './VmrackBandwidthControl.vue'
import type {VpsLine} from '../../../shared/vmrackPurchase'

const props=defineProps<{line:VpsLine;fixedOnly?:boolean;disabled:boolean;values:Record<string,string>}>()
const emit=defineEmits<{change:[key:string,value:string]}>()
const range=computed(()=>trafficRange(props.line))
const supportsTraffic=computed(()=>range.value.available&&!!(props.line.steps.length||props.line.max))
const metered=computed(()=>!props.fixedOnly&&props.values.billing_mode==='2')
const gb=ref(''),fixed=ref('')
const minFixed=computed(()=>Math.max(1,props.line.min))
const value=computed(()=>metered.value?gb.value:fixed.value)
const min=computed(()=>metered.value?range.value.min:minFixed.value)
const max=computed(()=>metered.value?range.value.max:props.line.max)
const step=computed(()=>metered.value?(props.line.storefrontTraffic&&props.line.unit==='1'?500:range.value.factor):props.line.bandwidthStep||1)
const limit=computed(()=>trafficBandwidth(props.line,Number(gb.value)))
function set(k:string,v:string){if(v!==props.values[k])emit('change',k,v)}
function sync(mode:boolean){
  if(!props.fixedOnly)set('billing_mode',mode?'2':'1')
  if(mode){
    const units=Number(gb.value)/range.value.factor
    set('traffic_limit',gb.value!==''&&Number.isSafeInteger(units)?String(units):'')
    set('traffic_unit',props.line.unit==='2'?'2':'1')
    set('bandwidth',limit.value===undefined?'':String(limit.value))
  }else set('bandwidth',fixed.value)
}
watch(()=>props.line,(l,previous)=>{
  const r=range.value
  if(!gb.value||Number(gb.value)<r.min||Number(gb.value)>r.max||Number(gb.value)%r.factor)gb.value=String(r.min)
  if(!fixed.value||Number(fixed.value)<minFixed.value||(l.max&&Number(fixed.value)>l.max))fixed.value=l.storefrontTraffic&&!l.min?'':String(minFixed.value)
  sync(!props.fixedOnly&&supportsTraffic.value&&(!previous||metered.value))
},{immediate:true})
function input(raw:string){
  if(metered.value)gb.value=raw
  else fixed.value=raw
  sync(metered.value)
}
</script>
<template>
<fieldset class="network"><legend>网络带宽</legend>
  <div v-if="!fixedOnly" class="modes" role="group" aria-label="网络带宽计费方式">
    <button type="button" :aria-pressed="metered" :disabled="disabled||!supportsTraffic" @click="sync(true)">流量计费</button>
    <button type="button" :aria-pressed="!metered" :disabled="disabled" @click="sync(false)">固定带宽</button>
  </div>
  <div class="caption">{{metered?'流量':fixedOnly?'固定带宽':'带宽'}}</div>
  <VmrackBandwidthControl :key="metered?'traffic':'fixed'" :value="value" :min="min" :max="max" :step="step" :metered="metered" :disabled="disabled" @input="input">
    <span v-if="metered" class="speed" aria-live="polite">带宽 {{limit===undefined?'—':limit+' Mbps'}}</span>
  </VmrackBandwidthControl>
</fieldset>
</template>
<style scoped>
.network{padding:0;margin:0;border:0;min-width:0}.network legend{font-size:15px;font-weight:600;padding:0;margin-bottom:10px}
.modes{display:inline-flex;padding:3px;gap:2px;border:1px solid var(--toolbar-divider);border-radius:8px;background:var(--control-background)}.modes button{padding:6px 12px;border-radius:5px;font-weight:550}.modes button[aria-pressed=true]{background:var(--primary);color:var(--primary-foreground,#fff)}
.caption{margin:14px 0 8px;font-weight:500}.speed{line-height:32px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
</style>
