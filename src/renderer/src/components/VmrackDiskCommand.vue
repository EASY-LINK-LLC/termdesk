<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,ref} from 'vue'
import type {VmrackApi} from '../../../shared/vmrack'
import type {DiskCommand,ResourceRow} from '../../../shared/vmrackResources'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Select from './ui/Select.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;disk:ResourceRow;operation:DiskCommand['type'];serverName?:string}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const {disk,operation,api,revision,account}=props
const enabled=disk.values.auto_renew==='false'
const title={attach:'挂载云硬盘',detach:'卸载云硬盘',autoRenew:enabled?'开启自动续费':'关闭自动续费'}[operation]
const loading=ref(false),failed=ref(false),busy=ref(false),selected=ref(''),acknowledged=ref(false)
const options=ref<{value:string;label:string}[]>([])
const ready=computed(()=>operation==='attach'?options.value.some(o=>o.value===selected.value):operation==='detach'?acknowledged.value:true)
let alive=true
async function load(){
  if(operation!=='attach'||loading.value)return
  loading.value=true;failed.value=false;selected.value=''
  try{
    const list=await api.list(revision,account)
    const region=disk.values.region_id
    options.value=list.filter(s=>[1,5].includes(s.status)&&(!region||!s.regionId||s.regionId===region))
      .map(s=>({value:s.serverId,label:[s.name,s.address,s.serverId].filter(Boolean).join(' · ')}))
  }catch(e){if(alive){failed.value=true;notify(errorText(e),'error')}}
  finally{loading.value=false}
}
async function submit(){
  if(!ready.value||busy.value)return
  busy.value=true
  try{
    const command:DiskCommand=operation==='autoRenew'?{type:operation,enabled}
      :{type:operation,serverId:operation==='attach'?selected.value:disk.values.server_id}
    await api.diskCommand(revision,account,disk.id,command)
    if(alive){notify(title+'指令已提交','info');emit('submitted')}
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <Dialog open :title="title" :busy="busy" :description="[disk.values.name,disk.values.size_gb&&disk.values.size_gb+' GB',disk.id].filter(Boolean).join(' · ')" @update:open="!$event&&emit('close')">
    <div class="disk-command">
      <template v-if="operation==='attach'">
        <p v-if="loading" role="status">正在读取云服务器…</p>
        <p v-else-if="failed||!options.length" role="alert">{{failed?'无法读取云服务器。':'没有同区域且运行中或已关机的云服务器。'}} <Button size="sm" @click="load">重试</Button></p>
        <template v-else>
          <span>目标云服务器</span>
          <Select v-model="selected" label="目标云服务器" placeholder="请选择云服务器" :options="options" :disabled="busy" wide-menu/>
          <p>挂载后，请在服务器系统内检查并挂载文件系统。</p>
        </template>
      </template>
      <template v-else-if="operation==='detach'">
        <span>当前实例　{{[serverName,disk.values.server_id].filter(Boolean).join(' · ')}}</span>
        <p>请先停止读写并在服务器系统内卸载文件系统，避免数据损坏。卸载后，该实例将无法访问此盘。</p>
        <label><input v-model="acknowledged" type="checkbox" :disabled="busy"/>已确认服务器不再使用此盘</label>
      </template>
      <p v-else>{{enabled?'开启后，VMRack 将从当前账号余额扣款，为此数据盘自动续费。':'关闭后，请在云硬盘到期前手动续费。'}}</p>
    </div>
    <template #footer>
      <Button :disabled="busy" @click="emit('close')">取消</Button>
      <Button :variant="operation==='detach'?'destructive':'primary'" :disabled="busy||!ready" @click="submit">{{busy?'正在提交…':'确认'+title}}</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.disk-command{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;overflow-wrap:anywhere}
p{color:var(--muted-foreground);line-height:1.7}
label{display:flex;align-items:center;gap:7px}input{accent-color:var(--primary)}
</style>
