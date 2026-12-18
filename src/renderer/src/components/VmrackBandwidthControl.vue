<script setup lang="ts">
import {computed,ref} from 'vue'
import {trafficLabel} from '../../../shared/vmrackBandwidth'

const props=defineProps<{value:string;min:number;max?:number;step:number;metered?:boolean;disabled:boolean}>()
const emit=defineEmits<{input:[value:string]}>()
const hasCeiling=computed(()=>props.max!==undefined&&props.max>0)
const customCeiling=ref(0)
const sliderMax=computed(()=>{
  const upper=hasCeiling.value?props.max!:Math.max(1000,props.min+props.step,customCeiling.value)
  return props.min+Math.floor((upper-props.min)/props.step)*props.step
})
const sliderValue=computed(()=>Math.max(props.min,Math.min(sliderMax.value,props.min+Math.round((Number(props.value)-props.min)/props.step)*props.step)))
const used=computed(()=>sliderMax.value>props.min?100*(sliderValue.value-props.min)/(sliderMax.value-props.min):0)
const format=(n:number)=>props.metered?trafficLabel(n):n>=1000&&n%1000===0?n/1000+' Gbps':n+' Mbps'
function edit(e:Event){
  const raw=(e.target as HTMLInputElement).value
  if(!hasCeiling.value&&Number.isSafeInteger(Number(raw)))customCeiling.value=Number(raw)
  emit('input',raw)
}
</script>
<template>
  <div class="controls">
    <div v-if="sliderMax>=min" class="slider">
      <input type="range" :aria-label="metered?'每月流量滑块':'固定带宽滑块'" :aria-valuetext="format(sliderValue)" :min="min" :max="sliderMax" :step="step" :value="sliderValue" :style="{'--used':used+'%'}" :disabled="disabled||sliderMax===min" @input="emit('input',($event.target as HTMLInputElement).value)" @click="!value&&emit('input',String(sliderValue))"/>
      <div class="bounds"><span>{{format(min)}}</span><span>{{format(sliderMax)}}</span></div>
    </div>
    <label class="amount"><input type="number" :aria-label="metered?'每月流量（GB）':'固定带宽（Mbps）'" :min="min" :max="hasCeiling?max:undefined" :step="step" :value="value" :disabled="disabled" required @input="edit" autocorrect="off" autocapitalize="off" spellcheck="false"/><span>{{metered?'GB/月':'Mbps'}}</span></label>
    <slot/>
  </div>
  <small v-if="!hasCeiling" class="hint">滑块用于快捷调节，也可输入更高带宽。可购范围以平台报价为准。</small>
</template>
<style scoped>
.controls{display:flex;align-items:flex-start;flex-wrap:wrap;gap:8px 14px}.slider{flex:1 1 200px;min-width:100px}
.slider input{appearance:none;width:100%;height:22px;margin:0;background:transparent;cursor:pointer;display:block}.slider input::-webkit-slider-runnable-track{height:5px;border-radius:9px;background:linear-gradient(to right,var(--primary) var(--used),color-mix(in srgb,var(--primary) 25%,var(--card)) var(--used))}.slider input::-webkit-slider-thumb{appearance:none;width:17px;height:17px;margin-top:-6px;border:2px solid var(--primary);background:var(--card);border-radius:50%}.slider input:disabled{cursor:default}
.bounds{display:flex;justify-content:space-between;font-size:11px;color:var(--muted-foreground)}.amount{display:inline-flex;align-items:center;border:1px solid var(--toolbar-divider);background:var(--card);border-radius:6px}.amount input{width:85px;border:0;background:transparent;color:inherit;padding:7px 8px;font:inherit;appearance:textfield}.amount input::-webkit-inner-spin-button,.amount input::-webkit-outer-spin-button{appearance:none}.amount span{border-left:1px solid var(--toolbar-divider);padding:6px 8px;color:var(--muted-foreground)}.hint{display:block;margin-top:6px;color:var(--muted-foreground)}
</style>
