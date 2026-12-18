<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { FilePenLine, Pause, Play, RefreshCw, RotateCw, Search, Square, ChevronsDown } from '@lucide/vue'
import type { DatabaseContainer } from '../../../../shared/dockerDatabase'
import type { ManagedService, SupervisorFileTarget, ProcessAction } from '../../../../shared/operations'
import { notify } from '../../tips'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import Dialog from '../ui/Dialog.vue'
import ActionTip from '../ui/ActionTip.vue'
import SupervisorFileDialog from './SupervisorFileDialog.vue'
import { read, errorText } from './client'

type Process = {id:string;name:string;state:string;config?:string;image?:string;project?:string;status?:string;managed?:boolean;ports?:string}
type Request = {id:string;name:string;action:ProcessAction}
const props=defineProps<{session:string;root:boolean;paused:boolean;product:ManagedService;instances?:DatabaseContainer[]}>()
const docker=props.product==='docker'
const heading=props.instances?'数据库实例':docker?'容器':'受管进程'
const searchLabel=props.instances?'搜索实例或镜像':docker?'搜索项目或容器':'搜索进程'
const lines=ref('100')
const ranges=[50,100,200].map(n=>({value:String(n),label:'最近 '+n+' 行'}))
const details=ref('')
const emit=defineEmits<{refresh:[];busy:[value:boolean];configFile:[path:string]}>()
const actions=[
  {id:'start',label:'启动',icon:Play},
  {id:'stop',label:'停止',icon:Square},
  {id:'restart',label:'重启',icon:RefreshCw}
] as const
const states:Record<string,string>={RUNNING:'运行中',STOPPED:'已停止',EXITED:'已退出',FATAL:'失败',BACKOFF:'启动失败',STARTING:'启动中',STOPPING:'停止中',UNKNOWN:'未知',CREATED:'已创建',PAUSED:'已暂停',RESTARTING:'重启中',REMOVING:'移除中',DEAD:'异常'}
const processes=ref<Process[]>([]), loading=ref(true), failure=ref('')
const query=ref(''), selected=ref('')
const filtered=computed(()=>processes.value.filter(p=>(p.name+' '+(p.project??'')+' '+(p.image??'')).toLowerCase().includes(query.value.trim().toLowerCase())))
const current=computed(()=>filtered.value.find(p=>p.id===selected.value)??filtered.value[0])
const active=ref<Request>(), confirm=ref<Request>(), editing=ref<SupervisorFileTarget>()
const opening=ref(false)
const suspended=computed(()=>props.paused||loading.value||!!active.value||!!confirm.value||!!editing.value||opening.value)
let disposed=false
async function refresh(){
  if(props.instances){emit('refresh');return}
  loading.value=true
  try{
    processes.value=docker
      ? (await read(props.session,'containers')).map(row=>({...row,state:row.state.toUpperCase()}))
      : (await read(props.session,'supervisorServices')).map(row=>({...row,id:row.name}))
    failure.value=''
  }catch(e){failure.value=errorText(e);processes.value=[]}
  finally{loading.value=false}
}
function allowed(p:Process,action:ProcessAction){
  if(!props.root||suspended.value||p.managed===false)return false
  if(action==='start')return (docker?['CREATED','EXITED']:['STOPPED','EXITED','FATAL']).includes(p.state)
  return p.state==='RUNNING'||(docker&&action==='stop'&&p.state==='RESTARTING')
}
function choose(p:Process, action:ProcessAction){
  if(!allowed(p,action))return
  selected.value=p.id
  const request={id:p.id,name:p.name,action}
  if(action==='start')void apply(request)
  else confirm.value=request
}
async function apply(request:Request){
  confirm.value=undefined
  const {id,name,action}=request
  const target=processes.value.find(p=>p.id===id)
  if(!target||!allowed(target,action))return
  const label=actions.find(item=>item.id===action)!.label
  active.value=request
  emit('busy',true)
  try{
    await logRead
    if(disposed)return
    if(docker)await read(props.session,'dockerContainerAction',{id,action})
    else await read(props.session,'supervisorProcessAction',{process:name,action})
    notify(name+' '+label+'指令已执行')
  }catch(e){notify(name+' '+label+'失败：'+errorText(e),'error')}
  finally{
    if(!disposed)await refresh()
    active.value=undefined
    emit('busy',false)
  }
}
async function openConfig(p:Process){
  if(!p.config)return
  opening.value=true
  await logRead
  if(!disposed)editing.value={process:p.name,path:p.config}
  opening.value=false
}

const stream=ref<'stdout'|'stderr'>('stdout'), follow=ref(true)
const output=ref<HTMLPreElement>(), log=ref(''), logError=ref(''), reading=ref(false), loaded=ref(false)
const name=computed(()=>current.value?.name)
const selectedId=computed(()=>current.value?.id)
const deferred=ref(false)
let token:string|undefined, received=false
const unsubscribe=window.termdesk?.ssh.onEvent(event=>{
  if(event.type!=='managed-log'||event.id!==props.session||event.token!==token)return
  if(event.text===undefined){
    token=undefined
    timer=setTimeout(loadLog,2000)
    return
  }
  log.value=((received?log.value:'')+event.text).slice(-65536)
  received=true
  void nextTick(keepLatest)
})
let logRead:Promise<void>|undefined
let timer:ReturnType<typeof setTimeout>|undefined
let generation=0
function cancelLog(){
  generation++
  if(token){
    void read(props.session,'stopManagedLog',{token}).catch(()=>{})
    token=undefined
  }
  clearTimeout(timer)
  reading.value=false
}
async function loadLog(){
  cancelLog()
  const version=generation, process=name.value, id=selectedId.value, channel=stream.value
  if(!id||!process||suspended.value||disposed)return
  reading.value=true
  // Serialize requests when an older server needs a snapshot instead of a stream.
  await logRead
  if(version!==generation)return
  token=follow.value?crypto.randomUUID():undefined
  received=false
  const request=docker
    ? read(props.session,'logs',{id,lines:Number(lines.value),token})
    : read(props.session,'supervisorLog',{process,stream:channel,token})
  logRead=request.then(async text=>{
    if(version!==generation)return
    logError.value=''
    deferred.value=text===null
    if(!text || typeof text==='string' || !text.following)token=undefined
    if(text===null)return
    loaded.value=true
    if(typeof text==='string')log.value=text
    else if('lines' in text){
      details.value=(text.running?'':'退出码 '+text.exit+' · ')+'已重启 '+text.restarts+' 次'
      if(!received)log.value=text.lines.join('\n')
    }else if(!received)log.value=''
    await nextTick()
    if(version===generation&&follow.value&&output.value)output.value.scrollTop=output.value.scrollHeight
  }).catch(e=>{
    if(version===generation){token=undefined;deferred.value=false;logError.value=errorText(e)}
  })
  await logRead
  if(version!==generation)return
  reading.value=false
  if(follow.value&&!token)timer=setTimeout(loadLog,logError.value?5000:2000)
}
function toggleFollow(){
  follow.value=!follow.value
  if(follow.value)void loadLog()
  else cancelLog()
}
let viewSize=''
function keepLatest(){
  const el=output.value
  if(!el)return
  viewSize=el.clientWidth+'x'+el.clientHeight
  if(follow.value)el.scrollTop=el.scrollHeight
}
watch(output,(el,_,cleanup)=>{
  if(!el)return
  const observer=new ResizeObserver(keepLatest)
  observer.observe(el)
  cleanup(()=>observer.disconnect())
})
function onScroll(){
  const el=output.value
  if(el&&viewSize!==el.clientWidth+'x'+el.clientHeight)return keepLatest()
  if(el&&follow.value&&el.scrollHeight-el.clientHeight-el.scrollTop>8)toggleFollow()
}
watch([selectedId,stream,lines],()=>{
  details.value=''
  log.value='';logError.value='';follow.value=true;loaded.value=false;deferred.value=false
  void loadLog()
})
watch(suspended,paused=>{
  if(paused)cancelLog()
  else if(follow.value)void loadLog()
})
watch(()=>props.instances,rows=>{
  if(!rows)return
  processes.value=rows.map(row=>({...row,state:row.state.toUpperCase(),project:row.managed?'TermDesk':'外部容器 · 只读'}))
  loading.value=false
},{immediate:true})
onMounted(()=>{if(!props.instances)void refresh()})
onBeforeUnmount(()=>{disposed=true;cancelLog();unsubscribe?.()})
</script>
<template>
  <section class="managed-processes" :class="docker?'docker-containers':'supervisor-processes'" :aria-label="heading">
    <div class="process-heading">
      <strong>{{heading}}</strong><span>{{ processes.length }}</span>
      <label><Search aria-hidden="true"/><input v-model="query" class="input" :placeholder="searchLabel" :aria-label="searchLabel" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
    </div>
    <div class="op-box process-list">
      <div v-for="p in filtered" :key="p.id" class="process" :class="{chosen:p.id===selectedId}">
        <button class="select-process" :aria-pressed="p.id===selectedId" :disabled="!!active" @click="selected=p.id">
          <span>{{p.name}}<small v-if="docker" class="project">{{p.project}}</small></span>
          <small class="op-state" :title="p.status" :class="{running:p.state==='RUNNING'&&!p.status?.includes('unhealthy'),error:['FATAL','BACKOFF','DEAD'].includes(p.state)||p.status?.includes('unhealthy'),warning:['STARTING','STOPPING','PAUSED','RESTARTING'].includes(p.state)}">{{active?.id===p.id?'执行中…':p.status?.includes('unhealthy')?'不健康':states[p.state]??p.state}}</small>
        </button>
        <div class="controls">
          <ActionTip v-for="op in actions" :key="op.id" :label="op.label+' '+p.name">
            <button :class="op.id" :aria-label="op.label+' '+p.name" :disabled="!allowed(p,op.id)" @click="choose(p,op.id)">
              <component :is="op.icon" aria-hidden="true"/><span>{{op.label}}</span>
            </button>
          </ActionTip>
        </div>
      </div>
      <p v-if="failure" class="op-note op-error" role="alert">{{failure}}</p>
      <p v-else-if="!filtered.length" class="op-note">{{loading?'正在读取…':query?'没有匹配的'+(docker?'容器':'进程'):'暂无'+heading}}</p>
    </div>
    <template v-if="current">
      <div v-if="docker" class="config"><span>{{current.image}}</span><small>{{details}}</small></div>
      <button v-else-if="current.config" class="config" :aria-label="'打开配置文件 '+current.config" :disabled="suspended" @click="openConfig(current)">
        <FilePenLine aria-hidden="true"/><span>{{current.config}}</span><strong>{{root?'编辑配置':'查看配置'}}</strong>
      </button>
      <p v-else class="op-note">未找到此进程的配置文件</p>
      <slot name="details" :instance="current"/>
      <div class="op-box viewer">
        <div class="log-toolbar">
          <strong>{{name}} 日志</strong>
          <div v-if="docker" class="range"><Select v-model="lines" :options="ranges" label="日志行数"/></div>
          <div v-else class="channels">
            <button :aria-pressed="stream==='stdout'" @click="stream='stdout'">标准输出</button>
            <button :aria-pressed="stream==='stderr'" @click="stream='stderr'">错误输出</button>
          </div>
          <button class="follow" :class="{live:follow}" :aria-label="follow?'暂停跟随':'跟随最新'" :title="follow?'暂停跟随':'跟随最新'" @click="toggleFollow">
            <component :is="follow?Pause:ChevronsDown" aria-hidden="true"/><span>{{follow?'暂停跟随':'跟随最新'}}</span>
          </button>
          <ActionTip label="刷新日志">
            <button :disabled="reading||suspended" aria-label="刷新日志" @click="loadLog"><RotateCw aria-hidden="true"/></button>
          </ActionTip>
        </div>
        <p v-if="logError" class="op-error" role="alert">{{logError}}</p>
        <p v-else-if="deferred&&follow" class="op-note" role="status">此日志需要 root 权限，终端空闲后自动更新。</p>
        <pre ref="output" tabindex="0" class="process-log" :aria-label="name+' 日志'" :class="{empty:!log}" @scroll.passive="onScroll">{{log||(!loaded&&reading?'正在读取日志…':logError?'':docker?'暂无容器日志':stream==='stderr'?'暂无错误输出，错误日志可能已合并到标准输出':'暂无标准输出')}}</pre>
      </div>
    </template>
    <Dialog v-if="confirm" :open="true" :title="(confirm.action==='stop'?'停止':'重启')+(docker?'容器 ':'进程 ')+confirm.name+'？'"
      :description="docker?'此操作会中断该容器正在处理的任务。':'此操作会中断该进程正在处理的任务。'"  @update:open="confirm=undefined">
      <template #footer>
        <Button @click="confirm=undefined">取消</Button>
        <Button variant="destructive" @click="apply(confirm)">确认{{confirm.action==='stop'?'停止':'重启'}}</Button>
      </template>
    </Dialog>
    <SupervisorFileDialog v-if="editing" :session="session" :target="editing" :root="root"
      @close="editing=undefined" @sftp="emit('configFile',$event)"/>
  </section>
</template>
<style scoped>
.managed-processes{margin-top:18px;min-width:0}
.process-heading,.process-heading label,.process,.select-process,.controls,.controls button,.config,.log-toolbar,.log-toolbar button,.channels{display:flex;align-items:center}
.process-heading{gap:7px;margin-bottom:8px}
.process-heading>span{font-size:12px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.process-heading label{position:relative;margin-left:auto;width:min(50%,225px)}
.process-heading label svg{position:absolute;left:9px;color:var(--muted-foreground)}
.process-heading .input{padding-left:30px;height:29px}
.managed-processes svg{width:15px;height:15px;flex:none}
.process-list{max-height:clamp(132px,23vh,235px);overflow:auto}
.process{padding:0 7px 0 11px;gap:10px}
.process+.process{border-top:1px solid var(--toolbar-divider)}
.process:not(.chosen):hover{background:var(--menu-hover)}
.select-process{min-width:0;flex:1;gap:6px;justify-content:space-between;text-align:left;padding:9px 0;min-height:44px}
.select-process span,.log-toolbar strong,.config span{overflow-wrap:anywhere;min-width:0}
.project{display:block;margin-top:2px;font-size:11px;color:var(--muted-foreground)}
.range{width:136px}
.range :deep(button){width:100%;justify-content:space-between}
.config small{flex:none;font-size:11px}
.select-process small.op-state{font-size:12px;color:var(--muted-foreground);flex:none}
.controls{gap:3px}
.controls button,.log-toolbar button{font-size:12px;gap:4px;min-height:27px;padding:4px 7px;border-radius:6px}
.controls button:enabled:hover,.log-toolbar button:enabled:hover,button.config:hover{background:var(--menu-hover)}
.controls button:disabled,.log-toolbar button:disabled{opacity:.35}
.start:enabled,.live{color:var(--success)}
.stop:enabled{color:var(--destructive)}
.config{gap:8px;text-align:left;width:100%;padding:12px 4px;color:var(--muted-foreground);font-size:12px}
.config span{flex:1}
.config strong{flex:none;font-weight:500;color:var(--primary)}
.log-toolbar{padding:7px 8px 7px 11px;gap:5px;flex-wrap:wrap}
.log-toolbar strong{font-size:12px;margin-right:auto}
.channels{padding:2px;border-radius:7px;background:var(--surface)}
.channels button{min-height:23px;color:var(--muted-foreground)}
.channels button[aria-pressed=true]{color:var(--foreground);background:var(--toolbar-control-background);box-shadow:0 1px 2px #0002}
.viewer .op-error{padding:8px 10px}
.process-log{background:var(--surface);padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;overflow:auto;overflow-anchor:none;height:clamp(165px,29vh,430px);margin:0;font:12px/1.65 'Source Code Pro',ui-monospace,monospace;user-select:text;tab-size:4}
.empty{color:var(--muted-foreground)}
@container (max-width:480px){
  .controls span{display:none}
  .controls button{padding:5px}
  .process{gap:4px}
  .log-toolbar strong{width:100%;margin:2px 0 4px}
  .follow{margin-left:auto}
}
@container (max-width:290px){
  .log-toolbar{gap:3px;padding-inline:7px}
  .log-toolbar button{padding-inline:5px}
  .follow span{display:none}
}
</style>
