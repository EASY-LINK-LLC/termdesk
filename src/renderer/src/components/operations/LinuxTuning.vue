<script setup lang="ts">
import { notify } from '../../tips'
import {computed,onBeforeUnmount,onMounted,ref,useId} from 'vue'
import { ArrowLeftRight, ChevronDown, Files, Gauge, ListOrdered, Network } from '@lucide/vue'
import type {LimitDetails,TuningChange,TuningOverview} from '../../../../shared/linuxTuning'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import RootSessionNotice from '../RootSessionNotice.vue'
import ToolHeader from './ToolHeader.vue'
import {read,errorText} from './client'

const props=defineProps<{session:string;title:string}>()
defineEmits<{back:[]}>()
const group=useId()
const info=ref<TuningOverview>(), limits=ref<LimitDetails>(), services=ref<string[]>([])
const busy=ref(false), error=ref(''), limitError=ref(''), serviceError=ref('')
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
      const {rows,status}=await read(props.session,'services')
      if(status!=='ready')throw new Error(status==='missing'?'远端未安装 systemctl':'当前环境未运行 systemd')
      services.value=rows.map(row=>row.name).filter(name=>name.endsWith('.service'))
    } catch(e){services.value=[];serviceError.value='服务列表不可用 · '+errorText(e)}
    if(!services.value.includes(unit.value))unit.value=''
    if(!disposed)await loadLimits()
  } catch(e){info.value=undefined;error.value=errorText(e)}
  finally{busy.value=false}
}
async function selectTarget(value:string){
  if(busy.value)return
  unit.value=value;busy.value=true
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
  busy.value=true;error.value=''
  try {notify(await read(props.session,'applyTuning',change.value))}
  catch(e){notify(errorText(e),'error')}
  finally{reviewing.value=false;busy.value=false}
  await refresh()
}
function mib(value:number|null){return value==null?'—':(value/1024).toLocaleString('zh-CN',{maximumFractionDigits:1})+' MiB'}
function rate(value:number|null){return value==null?'—':(value/1024).toFixed(1)+' KiB/s'}
function percent(used:number|string|null,total:number|string|null){
  return used!=null&&Number(total)>0?(Number(used)*100/Number(total)).toFixed(1)+'%':'—'
}
const swapUsed=computed(()=>{
  const host=info.value
  return host?.swapTotal!=null&&host.swapFree!=null?host.swapTotal-host.swapFree:null
})
onMounted(refresh)
</script>

<template>
  <ToolHeader :title="title" refresh-label="刷新参数与权限" :busy="busy" :refreshing="busy" @back="$emit('back')" @refresh="refresh"/>
  <p v-if="error" class="op-error" role="alert">{{error}}</p>
  <p v-if="busy&&!info" class="op-note">正在读取主机参数…</p>
  <template v-if="info">
    <RootSessionNotice v-if="!info.root"/>
    <h3>参数设置</h3>
    <div class="op-box tuning-group">
      <details :name="group">
        <summary class="op-row">
          <Gauge/><span>TCP 拥塞控制</span>
          <strong>{{info.algorithm??'不可用'}}</strong><ChevronDown/>
        </summary>
        <div class="tuning-body">
          <label class="op-field">目标算法<Select v-model="algorithm" :options="algorithms" label="目标拥塞控制算法" :disabled="!editable"/></label>
          <p class="op-note">BBR {{info.available.includes('bbr')?'已注册':info.bbrModule?'可加载模块':'未检测到'}}<template v-if="info.savedAlgorithm"> · 启动配置 {{info.savedAlgorithm}}</template></p>
          <details>
            <summary>出口队列 · {{info.iface||'未知网卡'}}</summary>
            <pre>{{info.qdisc||'未取得队列规则'}}</pre>
          </details>
          <div class="op-actions">
            <label><input v-model="persist" type="checkbox" :disabled="!editable"/>写入启动配置</label>
            <Button size="sm" :disabled="!editable||!algorithm||(algorithm===info.algorithm&&(!persist||info.savedAlgorithm===algorithm))" @click="review('algorithm')">审查更改</Button>
          </div>
        </div>
      </details>
      <details :name="group">
        <summary class="op-row">
          <Files/><span>打开文件数<small v-if="unit" :title="unit">{{unit}}</small></span>
          <strong v-if="limits" :title="(unit?'服务加载值':'SSH 会话值')+' · '+limits.target+' · 软限制 / 硬限制'">{{limits.soft}} / {{limits.hard}}</strong>
          <strong v-else>{{limitError?'读取失败':'读取中…'}}</strong><ChevronDown/>
        </summary>
        <div class="tuning-body">
          <label class="op-field">作用对象<Select :model-value="unit" :options="targets" label="选择登录用户或服务" :disabled="busy" @update:model-value="selectTarget"/></label>
          <p v-if="serviceError" class="op-note">{{serviceError}}</p>
          <p v-if="limitError" class="op-error" role="alert">{{limitError}}</p>
          <template v-if="limits">
            <div class="limit-inputs">
              <label>软限制<input v-model="soft" class="input" inputmode="numeric" :disabled="!editable" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
              <label>硬限制<input v-model="hard" class="input" inputmode="numeric" :disabled="!editable" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
            </div>
            <p v-if="!validLimits&&editable" class="op-error">{{info.nrOpen?'请输入正整数，软限制 ≤ 硬限制 ≤ '+info.nrOpen:'无法读取单进程上限'}}</p>
            <p v-if="limits.saved.length" class="op-note">已保存 · {{limits.saved.join(' / ')}}</p>
            <p v-if="!unit&&limits.usePam===false" class="op-note">SSH 已关闭 PAM，登录时不会应用此配置。</p>
            <p v-else-if="!unit&&!limits.pam" class="op-note">未检测到 SSH 加载 pam_limits，登录时可能不生效。</p>
            <details>
              <summary>{{unit?'系统限制与运行进程':'系统限制与 PAM'}}</summary>
              <p class="op-note">单进程上限 {{info.nrOpen??'—'}} · 整机已分配 / 上限 {{info.fileNr[0]??'—'}} / {{info.fileNr[2]??'—'}}</p>
              <p v-if="!unit" class="op-note">pam_limits {{limits.pam?'已配置':'未检测到'}} · UsePAM {{limits.usePam==null?'未核实':limits.usePam?'已开启':'已关闭'}}</p>
              <template v-else>
                <p class="op-note">运行进程 {{limits.processCount}}<template v-if="limits.processCount>limits.processes.length"> · 显示前 {{limits.processes.length}} 个</template></p>
                <p v-for="p in limits.processes" :key="p.pid" class="op-note">PID {{p.pid}} · 已用 {{p.used??'—'}} · 软 {{p.soft??'—'}} / 硬 {{p.hard??'—'}}</p>
              </template>
            </details>
            <div class="op-actions">
              <label v-if="unit&&limits.active"><input v-model="restart" type="checkbox" :disabled="!editable"/>保存后重启服务</label>
              <Button size="sm" :disabled="!editable||!validLimits" @click="review('nofile')">审查更改</Button>
            </div>
          </template>
        </div>
      </details>
    </div>

    <h3>运行状态</h3>
    <div class="op-box tuning-group">
      <details :name="group">
        <summary class="op-row">
          <ListOrdered/><span>TCP 监听队列</span>
          <strong>{{info.overflows==null?'—':'溢出 '+info.overflows+' 次'}}</strong><ChevronDown/>
        </summary>
        <div class="tuning-body">
          <div class="op-field"><span>监听 / 半连接上限</span><strong>{{info.somax??'—'}} / {{info.syn??'—'}}</strong></div>
          <p class="op-note">{{info.seconds}} 秒采样 · 监听端点 {{info.listenersTotal??'未取得'}}</p>
          <div v-if="info.listeners?.length" class="op-scroll">
            <div class="op-field"><span>监听地址</span><span>排队 / 上限</span></div>
            <div v-for="(row,i) in info.listeners" :key="i" class="op-field"><span>{{row.address}}</span><strong>{{row.queued}} / {{row.limit}}</strong></div>
            <p v-if="info.listenersTotal&&info.listenersTotal>info.listeners.length" class="op-note">显示前 {{info.listeners.length}} 项</p>
          </div>
        </div>
      </details>
      <details :name="group">
        <summary class="op-row">
          <Network/><span>连接跟踪</span>
          <strong>{{percent(info.connCount,info.connMax)}}</strong><ChevronDown/>
        </summary>
        <div class="tuning-body">
          <div class="op-field"><span>已用 / 上限</span><strong>{{info.connCount??'—'}} / {{info.connMax??'—'}}</strong></div>
        </div>
      </details>
      <details :name="group">
        <summary class="op-row">
          <ArrowLeftRight/><span>内存交换</span>
          <strong>{{info.swapTotal===0?'未启用':percent(swapUsed,info.swapTotal)}}</strong><ChevronDown/>
        </summary>
        <div class="tuning-body">
          <div class="op-field"><span>可用内存</span><strong>{{mib(info.memAvailable)}}</strong></div>
          <div class="op-field"><span>Swap 已用 / 总量</span><strong>{{mib(swapUsed)}} / {{mib(info.swapTotal)}}</strong></div>
          <div class="op-field"><span>换入 / 换出</span><strong>{{rate(info.swapRates[0])}} / {{rate(info.swapRates[1])}}</strong></div>
          <div class="op-field"><span>swappiness</span><strong>{{info.swappiness??'—'}}</strong></div>
        </div>
      </details>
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
.tuning-group{font-variant-numeric:tabular-nums}
.tuning-group>details+details{border-top:1px solid var(--toolbar-divider)}
summary{cursor:pointer}
summary:focus-visible{outline:1px solid var(--ring);outline-offset:-1px}
.op-row{min-height:46px;padding-inline:12px;gap:10px;list-style:none}
.op-row svg{flex:none;color:var(--muted-foreground)}
.op-row small{display:block;max-width:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}
.op-row strong{max-width:52%;font-weight:500;overflow-wrap:anywhere;text-align:right}
details[open]>.op-row svg{color:var(--success)}
details[open]>.op-row svg:last-child{transform:rotate(180deg)}
.tuning-body{padding:10px 12px;border-top:1px solid var(--toolbar-divider);background:var(--toolbar-background);font-size:12px;color:var(--muted-foreground);overflow-wrap:anywhere}
.tuning-body summary{padding:5px 0}
.tuning-body pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
.tuning-body .op-field{min-height:28px}
.tuning-body .op-field strong{text-align:right}
.tuning-body .op-actions{margin-bottom:0}
.op-actions label{display:flex;align-items:center;gap:6px;margin-right:auto;color:var(--foreground)}
.op-actions input{margin:0}
.limit-inputs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-block:10px}
.limit-inputs label{display:grid;gap:4px;min-width:0}
.limit-inputs input{width:100%;min-width:0}
@container(max-width:300px){
  .op-row{padding-inline:9px;gap:6px}
  .op-row strong{font-size:12px}
  .tuning-body{padding-inline:9px}
  .tuning-body .op-field{flex-wrap:wrap;gap:4px;padding-block:3px}
  .op-field strong{margin-left:auto}
}
</style>
