<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { SlidersHorizontal, WandSparkles, Users, Network, ShieldCheck, KeyRound, UserMinus, ChevronRight } from '@lucide/vue'
import { softwareNames, type SoftwareId } from '../../../../shared/software'
import { accountToolNames, type AccountTool } from './accountToolNames'
import SoftwareManager from './SoftwareManager.vue'
import LinuxTuning from './LinuxTuning.vue'

const props=defineProps<{session:string;visible:boolean;recoveryTool?:AccountTool}>()
const initialized=ref<boolean|'unknown'>()
watch([()=>props.session,()=>props.visible],async ([session,visible],_,onCleanup)=>{
  let current=true
  onCleanup(()=>{current=false})
  initialized.value=undefined
  if(!visible)return
  try{
    const used=await window.termdesk!.ssh.initializationUsed(session)
    if(current)initialized.value=used
  }catch{if(current)initialized.value='unknown'}
},{immediate:true})
const emit=defineEmits<{terminal:[];account:[tool:AccountTool];configFile:[path:string]}>()
const accountTools = [
  ['init',WandSparkles], ['accounts',Users], ['port',Network],
  ['policy',ShieldCheck], ['password',KeyRound], ['cleanup',UserMinus]
] as const
const tuning=ref(false)
const product=ref<SoftwareId>()
const panel=ref<HTMLElement>()
let listScroll=0
watch([tuning,product],async ([tool,software])=>{
  if(tool || software) listScroll=panel.value?.scrollTop ?? 0
  await nextTick()
  if(panel.value) panel.value.scrollTop=tool || software ? 0 : listScroll
})
</script>

<template>
  <section ref="panel" class="ops-panel" :class="{'ops-subpage':tuning || product}" :aria-label="tuning ? 'Linux 参数优化' : product ? softwareNames[product] : '运维工具'">
    <section v-if="!tuning && !product">
      <h3>常用功能</h3>
      <div class="op-box">
        <button v-for="[id,icon] in accountTools" :key="id" type="button" class="op-row" :disabled="id==='init' && (initialized===undefined || initialized===true)" @click="emit('account',id)">
          <component :is="icon"/><span>{{accountToolNames[id]}}</span>
          <small v-if="id==='init' && initialized!==false">{{ initialized==='unknown'?'检查失败':initialized?'已初始化':'检查中…' }}</small>
          <template v-else><small v-if="id===recoveryTool">待重试</small><ChevronRight/></template>
        </button>
        <button type="button" class="op-row" @click="tuning=true"><SlidersHorizontal/><span>Linux 参数优化</span><ChevronRight/></button>
      </div>
    </section>
    <SoftwareManager v-if="!tuning" v-model:product="product" :session="session" :visible="visible" @terminal="emit('terminal')" @config-file="emit('configFile',$event)"/>
    <LinuxTuning v-else-if="visible" :key="session" :session="session" title="Linux 参数优化" @back="tuning=false"/>
  </section>
</template>

<style scoped>
.op-row:disabled { color:var(--muted-foreground); cursor:default; background:transparent; }
</style>
