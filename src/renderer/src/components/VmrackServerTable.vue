<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {ArrowDownUp,CalendarClock,Copy,Plus,Server,Unlink2} from '@lucide/vue'
import type {VmrackApi,VmrackDetail} from '../../../shared/vmrack'
import {diskAttachment,displayResourceField as field,type ResourceRow} from '../../../shared/vmrackResources'
import VmrackDiskCommand from './VmrackDiskCommand.vue'
import VmrackRenewalDialog from './VmrackRenewalDialog.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'

const panels={
  disk:{title:'云硬盘',note:'',columns:{name:'名称',size_gb:'容量',disk_type:'类型',auto_renew:'自动续费',status:'状态',expire_at:'到期时间'}},
  ssh:{title:'SSH 密钥',note:'仅显示这台服务器已绑定的 SSH 密钥。',columns:{name:'名称',fingerprint:'公钥指纹',created_at:'创建时间'}},
  logs:{title:'最近操作',note:'',columns:{action:'类型',message:'操作',ip:'IP 地址',created_at:'操作时间',trace_id:'Trace ID'}}
}
const props=defineProps<{kind:keyof typeof panels;server:Pick<VmrackDetail,'serverId'|'name'>;metal?:boolean;account:string;revision:string;api:VmrackApi;disabled:boolean}>()
const emit=defineEmits<{bind:[];renewServer:[];diskSubmitted:[]}>()
const {kind,server,account,revision,api}=props
const panel=panels[kind]
async function copy(value:string){
  try{await navigator.clipboard.writeText(value);notify('已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
const busy=ref(false),failed=ref(false),rows=ref<ResourceRow[]>([]),query=ref(''),page=ref(1),pageSize=ref('20')
const sortable=kind==='disk'?'expire_at':'created_at',asc=ref(false)
const diskAction=ref<{disk:ResourceRow;operation:'renewal'|'detach'|'autoRenew'}>()
function diskSubmitted(){
  diskAction.value=undefined
  emit('diskSubmitted')
}
function value(row:ResourceRow,k:string){
  const v=row.values[k]
  if(k==='name'&&!v)return row.id
  if(k==='size_gb'&&v)return v+' GB'
  if(k==='auto_renew')return v==='true'?'已开启':v==='false'?'已关闭':'—'
  if(kind==='logs'&&k==='action')return v&&['未指定','创建','变更','删除','续费'][Number(v)]||v||'—'
  return field(kind==='logs'?'disk':kind,k,v)
}
const filtered=computed(()=>{
  const q=query.value.trim().toLowerCase()
  return rows.value.filter(r=>!q||Object.keys(panel.columns).some(k=>value(r,k).toLowerCase().includes(q)))
    .sort((a,b)=>(Number(a.values[sortable]||0)-Number(b.values[sortable]||0))*(asc.value?1:-1))
})
const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/Number(pageSize.value))))
const visible=computed(()=>filtered.value.slice((page.value-1)*Number(pageSize.value),page.value*Number(pageSize.value)))
watch([query,pageSize,asc],()=>{page.value=1})
let alive=true
async function load(extended=false){
  if(busy.value)return
  busy.value=true;failed.value=false
  try{
    if(props.metal&&extended){
      const result=await api.metalWeb(revision,account,server.serverId,{type:'logs'})
      if(result?.type==='logs'){rows.value=result.rows;page.value=1}
    }else rows.value=props.metal?await api.metalLogs(revision,account,server.serverId):await api.serverRows(revision,account,server.serverId,kind)
  }catch(e){if(alive){failed.value=!rows.value.length;notify(errorText(e),'error')}}
  finally{busy.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
  <div v-if="kind==='logs'" class="filter">
    <Input v-model="query" label="筛选操作" placeholder="筛选操作…"/>
    <Button v-if="metal" size="sm" :disabled="busy||disabled" @click="load(true)">登录官网补充 IP 和 Trace ID</Button>
  </div>
  <article v-else-if="kind!=='disk'">
    <div><h2>{{panel.title}}</h2><p>{{panel.note}}</p>
    </div>
    <Button v-if="kind==='ssh'" variant="primary" size="sm" :disabled="disabled" @click="emit('bind')"><Plus/>添加 SSH 密钥</Button>
  </article>
  <div v-if="busy" class="empty" role="status">正在读取{{panel.title}}…</div>
  <div v-else-if="failed" class="empty" role="alert">{{panel.title}}读取失败<Button size="sm" @click="load()">重试</Button></div>
  <div v-else-if="kind!=='logs'&&!rows.length" class="empty"><Server/>暂无{{kind==='ssh'?' SSH 密钥':panel.title}}</div>
  <template v-else>
    <div class="scroll">
      <table :aria-label="metal?'操作日志':panel.title" :class="{disks:kind==='disk'}"><thead><tr>
        <th v-for="(label,key) in panel.columns" :key="key" :aria-sort="key===sortable?(asc?'ascending':'descending'):undefined">
          <button v-if="key===sortable" @click="asc=!asc">{{label}}<ArrowDownUp/></button><template v-else>{{label}}</template>
        </th>
        <th v-if="kind==='disk'" class="action-column">操作</th>
      </tr></thead>
      <tbody><tr v-for="row in visible" :key="row.id">
        <td v-for="(_,key) in panel.columns" :key="key">
          {{value(row,key)}}
          <ActionTip v-if="metal&&(key==='ip'||key==='trace_id')&&row.values[key]" :label="key==='trace_id'?'复制 Trace ID':'复制 IP'"><button class="toggle" :aria-label="'复制 '+row.values[key]" @click="copy(row.values[key])"><Copy/></button></ActionTip>
          <button v-if="kind==='disk'&&key==='auto_renew'&&row.values.disk_type==='2'&&row.values.auto_renew" class="toggle"
            :disabled="disabled" :aria-label="(row.values.auto_renew==='true'?'关闭':'开启')+'自动续费 '+value(row,'name')"
            @click="diskAction={disk:row,operation:'autoRenew'}">{{row.values.auto_renew==='true'?'关闭':'开启'}}</button>
        </td>
        <td v-if="kind==='disk'"><div class="actions">
          <ActionTip v-if="row.values.disk_type==='1'" label="随实例续费"><Button size="icon-sm" variant="ghost" :disabled="disabled" aria-label="随实例续费" @click="emit('renewServer')"><CalendarClock/></Button></ActionTip>
          <template v-else-if="row.values.disk_type==='2'">
            <ActionTip v-if="diskAttachment(row.values)==='detach'&&row.values.server_id===server.serverId" label="卸载云硬盘"><Button size="icon-sm" variant="ghost"
              :disabled="disabled" :aria-label="'卸载 '+value(row,'name')" @click="diskAction={disk:row,operation:'detach'}"><Unlink2/></Button></ActionTip>
            <ActionTip label="续费云硬盘"><Button size="icon-sm" variant="ghost" :disabled="disabled" :aria-label="'续费 '+value(row,'name')" @click="diskAction={disk:row,operation:'renewal'}"><CalendarClock/></Button></ActionTip>
          </template>
          <template v-else>—</template>
        </div></td>
      </tr></tbody></table>
      <p v-if="!visible.length" class="empty">{{query?'没有匹配的操作':'暂无操作记录'}}</p>
    </div>
    <footer>
      <span>共 {{filtered.length}} 条</span>
      <Select v-model="pageSize" label="每页条数" :options="['10','20','50'].map(value=>({value,label:value+' 条 / 页'}))"/>
      <Button size="sm" :disabled="page===1" @click="page--">上一页</Button>{{page}} / {{pages}}
      <Button size="sm" :disabled="page===pages" @click="page++">下一页</Button>
    </footer>
  </template>
  <template v-if="diskAction">
    <VmrackRenewalDialog v-if="diskAction.operation==='renewal'" :target="{resource:'disk',id:diskAction.disk.id,name:value(diskAction.disk,'name'),expires:diskAction.disk.values.expire_at}"
      :api="api" :account="account" :revision="revision" @close="diskAction=undefined" @submitted="diskSubmitted"/>
    <VmrackDiskCommand v-else :disk="diskAction.disk" :operation="diskAction.operation" :server-name="server.name"
      :api="api" :account="account" :revision="revision" @close="diskAction=undefined" @submitted="diskSubmitted"/>
  </template>
</template>
<style scoped src="./vmrackResourceList.css"></style>
<style scoped>
article,footer,th button,.empty{display:flex;align-items:center;gap:10px}
article,.scroll{border:1px solid var(--toolbar-divider);background:var(--card);border-radius:12px}
article{justify-content:space-between;padding:17px 18px;flex-wrap:wrap;margin-bottom:14px}
h2{font-size:14px;margin:0 0 6px}p,small,footer,.empty,th{color:var(--muted-foreground);font-size:12px}p{line-height:1.6;margin:0}
svg{width:15px;height:15px}.filter{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:14px}.filter .input{width:240px}.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:13px 14px}th{white-space:nowrap;font-weight:500;background:var(--control-background)}th button{gap:5px}
td{user-select:text;overflow-wrap:anywhere;min-width:82px;border-top:1px solid var(--toolbar-divider)}
.disks :is(th,td){padding:9px 10px;min-width:0;white-space:nowrap}
.disks td:first-child{min-width:110px;white-space:normal}
.toggle{margin-left:6px;color:var(--primary);font-size:12px}
.empty{justify-content:center;flex-direction:column;min-height:185px}.empty svg{width:50px;height:50px;opacity:.45;stroke-width:1.2}
footer{justify-content:flex-end;margin-top:14px;flex-wrap:wrap}footer :deep(.termdesk-select-trigger){width:110px;height:32px}
</style>
