<script setup lang="ts">
import {computed,ref,onMounted,onBeforeUnmount} from 'vue'
import type {VmrackApi,VmrackDetail,ServerCommand} from '../../../shared/vmrack'
import {errorText} from './operations/client'
import {notify} from '../tips'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
const props=defineProps<{api:VmrackApi;revision:string;account:string;server:Pick<VmrackDetail,'name'|'serverId'|'autoRenew'>;metal?:boolean;operation:ServerCommand['type']}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const {operation,server,api,revision,account}=props
const title={rename:'修改服务器名称',start:'开机',stop:'关机',reboot:'重启',renew:server.autoRenew?'关闭自动续费':'开启自动续费',firewall:'更换防火墙',bind:'添加 SSH 密钥'}[operation]
const note={
  start:'确认启动这台服务器？',stop:'关机会中断这台服务器上的服务和连接，请确认已保存数据。',
  reboot:'重启会暂时中断这台服务器上的服务和连接。',
  renew:server.autoRenew?'关闭后，请在到期前手动续费。':'开启后，平台将在续费时从当前账号余额扣款。',
  firewall:'更换防火墙可能中断现有连接，请确认新规则允许登录。',bind:'绑定后，持有对应私钥的用户可使用该密钥登录服务器。',rename:''
}[operation]
const name=ref(server.name),selected=ref(''),busy=ref(false),loading=ref(false),failed=ref(false)
const options=ref<{value:string;label:string}[]>([])
const validName=computed(()=>/^[\p{Script=Han}A-Za-z0-9_.-]{1,20}$/u.test(name.value.trim()))
const choosing=operation==='bind'||operation==='firewall'
const ready=computed(()=>operation==='rename'?validName.value&&name.value.trim()!==server.name:!choosing||!!selected.value)
let alive=true
async function load(){
  if(!choosing||loading.value)return
  loading.value=true;failed.value=false
  try{
    const rows=await api.resources(revision,account,operation==='bind'?'ssh':'firewall')
    options.value=rows.map(r=>({
      value:r.id,
      label:operation==='bind'?(r.values.name?.trim()||'未命名密钥'):(r.values.name||'未命名')+' · '+r.id
    }))
  }catch(e){if(alive){failed.value=true;notify(errorText(e),'error')}}
  finally{loading.value=false}
}
async function submit(){
  if(busy.value||!ready.value)return
  const command:ServerCommand=operation==='rename'?{type:operation,name:name.value.trim()}
    :operation==='bind'?{type:operation,key:selected.value}:operation==='firewall'?{type:operation,group:selected.value}
    :operation==='renew'?{type:operation,enabled:!server.autoRenew}:{type:operation}
  busy.value=true
  try{
    if(props.metal){
      if(command.type==='firewall'||command.type==='bind')throw new Error('裸金属不支持此操作')
      await api.metalCommand(revision,account,server.serverId,command)
    }else await api.serverCommand(revision,account,server.serverId,command)
    if(alive){notify(title+'指令已提交','info');emit('submitted')}
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <Dialog open :title="title" :description="server.name+' · '+server.serverId" :busy="busy" @update:open="!$event&&emit('close')">
    <form id="vm-server-command" @submit.prevent="submit">
      <label v-if="operation==='rename'">服务器名称
        <Input v-model="name" label="服务器名称" :disabled="busy"/>
        <small v-if="!validName" role="alert">请输入 1 至 20 个汉字、字母、数字、点、下划线或短横线。</small>
      </label>
      <template v-if="choosing">
        <p v-if="failed">读取失败。<Button size="sm" @click="load">重试</Button></p>
        <Select v-else-if="options.length" v-model="selected" :options="options" :label="title" :placeholder="operation==='bind'?'选择 SSH 密钥':'选择防火墙'" :disabled="busy"/>
        <p v-else>{{loading?'正在读取…':operation==='bind'?'请先在 SSH 密钥页导入公钥。':'请先在防火墙页创建安全组。'}}</p>
      </template>
      <p v-if="note">{{note}}</p>
    </form>
    <template #footer><Button :disabled="busy" @click="emit('close')">取消</Button>
      <Button type="submit" form="vm-server-command" :disabled="busy||!ready" :variant="operation==='reboot'||operation==='stop'?'destructive':'primary'">确认{{title}}</Button>
    </template>
  </Dialog>
</template>
<style scoped>
label{display:grid;gap:8px}small{color:var(--destructive)}p{line-height:1.65}
</style>
