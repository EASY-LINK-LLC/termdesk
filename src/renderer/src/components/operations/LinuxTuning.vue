<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import type {LimitDetails,TuningChange,TuningOverview} from '../../../../shared/linuxTuning'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import RootSessionNotice from '../RootSessionNotice.vue'
import ToolHeader from './ToolHeader.vue'
import {read,errorText} from './client'

const props=defineProps<{session:string;title:string}>()
defineEmits<{back:[]}>()
const info=ref<TuningOverview>(), limits=ref<LimitDetails>(), services=ref<string[]>([])
const busy=ref(false), error=ref(''), notice=ref(''), limitError=ref(''), serviceError=ref('')
const unit=ref(''), algorithm=ref(''), persist=ref(false), restart=ref(false), soft=ref(''), hard=ref('')
const change=ref<TuningChange>(), reviewing=ref(false)
let disposed=false
onBeforeUnmount(()=>{disposed=true})

const algorithms=computed(()=>[...(info.value?.available??[]),...(info.value?.bbrModule?['bbr']:[])].map(value=>({
  value,label:value+(value==='bbr'&&info.value?.bbrModule?' · 需加载模块':'')
})))
const targets=computed(()=>[{value:'',label:'登录用户 · '+(info.value?.login??'')},...services.value.map(value=>({value,label:value}))])
const editable=computed(()=>info.value?.root&&!busy.value)
const validLimits=computed(()=>/^\d+$/.test(soft.value)&&/^\d+$/.test(hard.value)&&Number(soft.value)>0
  &&Number(soft.value)<=Number(hard.value)&&Number(hard.value)<=Number(info.value?.nrOpen))

async function loadLimits(){
  limits.value=undefined
  restart.value=false
  limitError.value=''
  try {
    const result=await read(props.session,'tuningLimits',{unit:unit.value})
    limits.value=result
    const defaults=!unit.value&&result.saved.length===2?result.saved:[result.soft,result.hard]
    soft.value=defaults[0]
    hard.value=defaults[1]
  } catch(e){limitError.value=errorText(e)}
}
async function refresh(){
  if(disposed||busy.value)return
  busy.value=true
  error.value=''; serviceError.value=''
  try {
    const result=await read(props.session,'tuning')
    if(disposed)return
    info.value=result
    algorithm.value=result.algorithm??''
    persist.value=!!result.savedAlgorithm&&result.savedAlgorithm===algorithm.value
    try {
      const rows=await read(props.session,'services')
      services.value=rows.map(row=>row.name).filter(name=>name.endsWith('.service'))
    } catch(e){services.value=[];serviceError.value='服务列表不可用 · '+errorText(e)}
    if(!services.value.includes(unit.value))unit.value=''
    if(!disposed)await loadLimits()
  } catch(e){info.value=undefined;error.value=errorText(e)}
  finally{busy.value=false}
}
async function selectTarget(value:string){
  if(busy.value)return
  unit.value=value;busy.value=true;notice.value=''
  try {await loadLimits()} finally{busy.value=false}
}
function review(setting:'nofile'|'algorithm'){
  const host=info.value, target=limits.value
  if(!editable.value||!host)return
  if(setting==='algorithm'&&host.algorithm){
    change.value={setting,algorithm:algorithm.value,previous:host.algorithm,persist:persist.value,version:host.version}
  }else if(setting==='nofile'&&target&&validLimits.value){
    change.value={setting,unit:unit.value,soft:Number(soft.value),hard:Number(hard.value),restart:restart.value,
      previous:[target.soft,target.hard],version:target.version}
  }else return
  reviewing.value=true
}
async function apply(){
  if(!change.value||!editable.value||!reviewing.value)return
  busy.value=true;notice.value='';error.value=''
  let failure=''
  try {notice.value=await read(props.session,'applyTuning',change.value)}
  catch(e){failure=errorText(e)}
  finally{reviewing.value=false;busy.value=false}
  await refresh()
  if(failure)error.value=[failure,error.value].filter(Boolean).join(' · ')
}
function mib(value:number|null){return value==null?'—':(value/1024).toLocaleString('zh-CN',{maximumFractionDigits:1})+' MiB'}
function rate(value:number|null){return value==null?'—':(value/1024).toFixed(1)+' KiB/s'}
const connRatio=computed(()=>{
  const count=info.value?.connCount,max=Number(info.value?.connMax)
  return count!=null&&max>0?'（'+(Number(count)*100/max).toFixed(1)+'%）':''
})
onMounted(refresh)
</script>

<template>
  <ToolHeader :title="title" refresh-label="刷新参数与权限" :busy="busy" :refreshing="busy" @back="$emit('back')" @refresh="refresh"/>
  <p v-if="error" class="op-error" role="alert">{{error}}</p>
  <p v-if="notice" class="op-note" role="status">{{notice}}</p>
  <p v-if="busy&&!info" class="op-note">正在读取主机参数…</p>
  <template v-if="info">
    <RootSessionNotice v-if="!info.root"/>
    <h3>TCP 拥塞控制</h3>
    <div class="op-box tuning-box">
      <div class="op-field"><span>当前算法</span><strong>{{info.algorithm??'不可用'}}</strong></div>
      <div class="op-field"><span>BBR</span><span>{{info.available.includes('bbr')?'已注册':info.bbrModule?'可加载模块':'未检测到'}}</span></div>
      <details><summary>出口队列 · {{info.iface||'未知网卡'}}</summary><pre>{{info.qdisc||'未取得队列规则'}}</pre></details>
      <p v-if="info.savedAlgorithm" class="op-note">TermDesk 启动配置 · {{info.savedAlgorithm}}</p>
      <label class="op-field">目标算法<Select v-model="algorithm" :options="algorithms" label="目标拥塞控制算法" :disabled="!editable"/></label>
      <label><input v-model="persist" type="checkbox" :disabled="!editable"/> 同时写入启动配置</label>
      <div class="op-actions"><Button size="sm" :disabled="!editable||!algorithm||(algorithm===info.algorithm&&(!persist||info.savedAlgorithm===algorithm))" @click="review('algorithm')">审查更改</Button></div>
    </div>
    <h3>打开文件数</h3>
    <div class="op-box tuning-box">
      <label class="op-field">作用对象<Select :model-value="unit" :options="targets" label="选择登录用户或服务" :disabled="busy" @update:model-value="selectTarget"/></label>
      <p v-if="serviceError" class="op-note">{{serviceError}}</p>
      <p v-if="limitError" class="op-error">{{limitError}}</p>
      <template v-if="limits">
        <div class="op-field"><span>{{unit?'服务加载值':'SSH 会话值'}} · 软 / 硬</span><strong>{{limits.soft}} / {{limits.hard}}</strong></div>
        <p v-if="limits.saved.length" class="op-note">已保存 · {{limits.saved.join(' / ')}}</p>
        <p v-if="!unit" class="op-note">{{limits.pam?'SSH 的 PAM 会话配置包含 pam_limits':'未检测到 SSH PAM 会话加载 pam_limits'}}。{{limits.usePam===null?'SSH 的 UsePAM 状态未核实':limits.usePam?'SSH 已启用 PAM':'SSH 已关闭 PAM，登录时不会应用此配置'}}。</p>
        <details v-if="unit"><summary>运行进程 · {{limits.processCount}}</summary>
          <p v-for="p in limits.processes" :key="p.pid" class="op-note">PID {{p.pid}} · 已用 {{p.used??'—'}} · 软 {{p.soft??'—'}} / 硬 {{p.hard??'—'}}</p>
          <p v-if="limits.processCount>limits.processes.length" class="op-note">显示前 {{limits.processes.length}} 个进程</p>
        </details>
        <div class="limit-inputs"><label>软限制<input v-model="soft" class="input" inputmode="numeric" :disabled="!editable"/></label><label>硬限制<input v-model="hard" class="input" inputmode="numeric" :disabled="!editable"/></label></div>
        <p class="op-note">单进程硬限制上界 {{info.nrOpen??'—'}} · 整机已分配 / 上限 {{info.fileNr[0]??'—'}} / {{info.fileNr[2]??'—'}}</p>
        <label v-if="unit&&limits.active"><input v-model="restart" type="checkbox" :disabled="!editable"/> 保存后重启此服务</label>
        <div class="op-actions"><Button size="sm" :disabled="!editable||!validLimits" @click="review('nofile')">审查更改</Button></div>
      </template>
    </div>
    <h3>TCP 监听队列</h3>
    <div class="op-box tuning-box">
      <div class="op-field"><span>监听 / 半连接队列上限</span><strong>{{info.somax??'—'}} / {{info.syn??'—'}}</strong></div>
      <p class="op-note">{{info.seconds}} 秒采样新增监听溢出 {{info.overflows??'—'}} 次</p>
      <details><summary>监听端点 · {{info.listenersTotal??'未取得'}}</summary>
        <div v-for="(row,i) in info.listeners" :key="i" class="op-field"><span>{{row.address}}</span><span>{{row.queued}} / {{row.limit}}</span></div>
        <p class="op-note">当前排队 / backlog，最多显示 100 项</p>
      </details>
    </div>
    <h3>连接跟踪</h3>
    <div class="op-box tuning-box"><div class="op-field"><span>已用 / 上限</span><strong>{{info.connCount??'—'}} / {{info.connMax??'—'}} {{connRatio}}</strong></div></div>
    <h3>内存交换</h3>
    <div class="op-box tuning-box">
      <div class="op-field"><span>可用内存</span><strong>{{mib(info.memAvailable)}}</strong></div>
      <div class="op-field"><span>Swap 已用 / 总量</span><span>{{mib(info.swapTotal!=null&&info.swapFree!=null?info.swapTotal-info.swapFree:null)}} / {{mib(info.swapTotal)}}</span></div>
      <div class="op-field"><span>换入 / 换出</span><span>{{rate(info.swapRates[0])}} / {{rate(info.swapRates[1])}}</span></div>
      <div class="op-field"><span>swappiness</span><strong>{{info.swappiness??'—'}}</strong></div>
    </div>
  </template>
  <Dialog v-model:open="reviewing" :busy="busy" title="审查参数更改" :description="info?.host">
    <template v-if="change?.setting==='algorithm'"><p>默认 TCP 算法 · {{change.previous}} → {{change.algorithm}}</p>
      <p class="op-note">应用于后续新连接。{{change.persist?'写入 /etc/sysctl.d/99-termdesk-congestion.conf':'仅修改运行值，保留现有启动配置'}}。</p>
      <p v-if="change.algorithm==='bbr'&&info?.bbrModule" class="op-note">将加载 tcp_bbr 模块。</p>
    </template>
    <template v-if="change?.setting==='nofile'"><p>{{limits?.target}} · 软 / 硬限制</p>
      <p>{{change.previous.join(' / ')}} → {{change.soft}} / {{change.hard}}</p>
      <p class="op-note">{{limits?.path}}</p>
      <p class="op-note">{{change.unit?(change.restart?'保存后重启此服务，现有连接可能中断。':'保存后于服务下次启动生效。'):'下次通过 PAM 登录后生效。'}}</p>
      <p v-if="change.soft>1024" class="op-note">使用 select() 的旧程序无法处理编号超过 1023 的文件描述符。</p>
    </template>
    <template #footer><Button :disabled="busy" @click="reviewing=false">取消</Button><Button variant="primary" :disabled="busy" @click="apply">{{busy?'正在应用…':'确认应用'}}</Button></template>
  </Dialog>
</template>

<style scoped>
.tuning-box{padding:6px 10px 8px}
.tuning-box label,.tuning-box summary{font-size:12px}
.tuning-box summary{cursor:pointer;padding:6px 0}
.tuning-box pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
.tuning-box .op-actions{margin-bottom:0}
.limit-inputs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}
.limit-inputs label{display:grid;gap:4px;min-width:0}
.limit-inputs input{width:100%;min-width:0}
</style>
