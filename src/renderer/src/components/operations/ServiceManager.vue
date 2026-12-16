<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Container, Workflow, Play, RefreshCw, RotateCw, Square, FilePlus, Trash2 } from '@lucide/vue'
import type { ManagedService, OpsResponse, ServiceAction } from '../../../../shared/operations'
import { softwareNames } from '../../../../shared/software'
import { notify } from '../../tips'
import RootSessionNotice from '../RootSessionNotice.vue'
import Dialog from '../ui/Dialog.vue'
import Button from '../ui/Button.vue'
import { read, errorText } from './client'
import ManagedProcesses from './ManagedProcesses.vue'
import ToolHeader from './ToolHeader.vue'

const props=defineProps<{session:string;product:ManagedService;version:string;backLabel:string;root:boolean|null;busy:boolean;configOpen:boolean}>()
const emit=defineEmits<{back:[];refresh:[];generate:[];versions:[];remove:[];configFile:[path:string]}>()
const name=computed(()=>softwareNames[props.product])
const info=ref<OpsResponse['serviceOverview']>(), failure=ref('')
const loading=ref(true), active=ref<ServiceAction>(), confirm=ref<ServiceAction>()
const processBusy=ref(false)
const busy=computed(()=>props.busy||!!active.value||processBusy.value)
const actions=[
  {id:'start',label:'启动',icon:Play},
  {id:'stop',label:'停止',icon:Square},
  {id:'restart',label:'重启',icon:RefreshCw},
  {id:'reload',label:'重载',icon:RotateCw}
] as const
const visibleActions=computed(()=>actions.filter(op=>op.id!=='reload'||props.product==='supervisor'))
const confirmLabel=computed(()=>actions.find(op=>op.id===confirm.value)?.label)
const confirmDescription=computed(()=>{
  if(confirm.value==='reload')return '将应用所有程序配置变更。已修改或删除的进程组会停止，新增或修改的程序按 autostart 设置启动。'
  return props.product==='docker'?'此操作可能中断正在运行的容器。':'此操作会中断 Supervisor 管理的进程。'
})
const stateLabel=computed(()=>({running:'运行中',stopped:'已停止',unknown:'状态未知'}[info.value?.state??'unknown']))
const listRevision=ref(0)
let disposed=false
async function refresh(){
  loading.value=true
  try{
    const result=await read(props.session,'serviceOverview',{product:props.product})
    if(!disposed){info.value=result;failure.value='';listRevision.value++}
  }catch(e){if(!disposed){info.value=undefined;failure.value=errorText(e)}}
  finally{if(!disposed)loading.value=false}
}
function allowed(action:ServiceAction){
  return props.root && !busy.value && !loading.value && info.value?.state===(action==='start'?'stopped':'running')
}
async function apply(action:ServiceAction){
  confirm.value=undefined
  if(!allowed(action))return
  active.value=action
  try{
    await read(props.session,'serviceAction',{product:props.product,action})
    notify(action==='reload'?'Supervisor 配置已重载':name.value+' '+actions.find(item=>item.id===action)!.label+'指令已执行')
  }catch(e){notify(name.value+' 操作失败：'+errorText(e),'error')}
  finally{if(!disposed)await refresh();active.value=undefined}
}
onMounted(refresh)
onBeforeUnmount(()=>{disposed=true})
</script>

<template>
  <ToolHeader :title="'常用软件 › '+name" :back-label="backLabel" refresh-label="刷新服务状态" :refreshing="loading" :busy="busy" @back="emit('back')" @refresh="emit('refresh');refresh()"/>
  <div class="service-identity">
    <span class="service-icon"><component :is="product==='docker'?Container:Workflow"/></span>
    <div><h2>{{name}}</h2><small>已安装 {{version}}<template v-if="info"> · {{info.manager}}</template></small></div>
    <span class="op-state" :class="{running:info?.state==='running'}">{{loading&&!info?'读取中…':stateLabel}}</span>
  </div>
  <RootSessionNotice v-if="root===false"/><p v-else-if="root===null" class="op-note">请回到空闲终端后刷新权限。</p>
  <div class="service-actions">
    <Button v-for="op in visibleActions" :key="op.id" size="sm" :class="op.id" :disabled="!allowed(op.id)" @click="op.id==='start'?apply(op.id):confirm=op.id"><component :is="op.icon"/>{{active===op.id?'执行中…':op.label}}</Button>
    <Button v-if="product==='supervisor'" size="sm" :disabled="busy" @click="emit('generate')"><FilePlus/>生成配置</Button>
    <Button size="sm" :disabled="busy" @click="emit('versions')">版本管理</Button>
    <Button size="sm" class="remove" :disabled="busy||!root" @click="emit('remove')"><Trash2/>卸载…</Button>
  </div>
  <p v-if="failure" class="op-error" role="status">{{failure}}</p>
  <ManagedProcesses v-if="info?.state==='running'&&!active" :key="listRevision" :session="session" :root="!!root"
    :product="product" :paused="!!confirm || configOpen || props.busy || loading" @busy="processBusy=$event" @config-file="emit('configFile',$event)"/>
  <Dialog :open="!!confirm" :title="confirm==='reload'?'重载 Supervisor 配置？':confirmLabel+' '+name+'？'" :description="confirmDescription" @update:open="confirm=undefined">
    <template #footer><Button @click="confirm=undefined">取消</Button><Button :variant="confirm==='reload'?'primary':'destructive'" @click="confirm&&apply(confirm)">确认{{confirmLabel}}</Button></template>
  </Dialog>
</template>

<style scoped>
.service-identity,.service-actions{display:flex;align-items:center;gap:8px}
.service-identity{margin:16px 0 10px;gap:10px}
.service-identity h2{font-size:20px;line-height:1.3}
.service-identity small{color:var(--muted-foreground);overflow-wrap:anywhere}
.service-icon{display:flex;padding:9px;border-radius:8px;background:var(--toolbar-active-background);color:var(--success)}
.service-icon svg{width:22px;height:22px}
.service-identity .op-state{margin-left:auto;white-space:nowrap;padding:2px 8px;border:1px solid var(--toolbar-divider);border-radius:12px}
.service-actions{flex-wrap:wrap;gap:6px;margin-bottom:14px}
.service-actions .start:enabled{color:var(--success)}
.service-actions .stop:enabled,.service-actions .remove:enabled{color:var(--destructive)}
</style>
