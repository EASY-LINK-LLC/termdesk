<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onMounted,onBeforeUnmount,ref} from 'vue'
import {CalendarClock,Link2,Unlink2,RotateCw,Search,Pencil,Plus} from '@lucide/vue'
import type {VmrackApi,VmrackServer} from '../../../shared/vmrack'
import {diskAttachment,type DiskCommand,resourceTypes,relatedColumns,displayResourceField as field,type ResourceKind,type ResourceRow} from '../../../shared/vmrackResources'
import VmrackDiskCommand from './VmrackDiskCommand.vue'
import VmrackRenewalDialog from './VmrackRenewalDialog.vue'
import Select from './ui/Select.vue'
import VmrackMetalAddresses from './VmrackMetalAddresses.vue'
import VmrackMetalDetail from './VmrackMetalDetail.vue'
import VmrackFirewallDetail from './VmrackFirewallDetail.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'
const props=defineProps<{api:VmrackApi;revision:string;account:string;kind:ResourceKind;servers:VmrackServer[]}>()
const selectedResource=defineModel<ResourceRow>('selectedResource')
function updateResource(row:ResourceRow){
  const previous=rows.value.find(r=>r.id===row.id)
  if(previous)previous.values=row.values
}
const diskTypes=[{value:'2',label:'数据盘'},{value:'1',label:'系统盘'},{value:'all',label:'全部类型'}]
const diskType=ref('2')
const diskAction=ref<{disk:ResourceRow;operation:DiskCommand['type']|'renewal'}>()
const serverNames=computed(()=>new Map(props.servers.map(s=>[s.serverId,s.name])))
const spec=computed(()=>resourceTypes[props.kind])
const columns=computed(()=>Object.entries(spec.value.columns).filter(([k])=>k!=='disk_type'||diskType.value==='all'))
function diskSubmitted(){
  diskAction.value=undefined
  void load()
}
function diskInstance(row:ResourceRow){
  const id=row.values.server_id
  return serverNames.value.get(id)||(!id&&row.values.status==='2'?'未挂载':field('disk','server_id',id))
}
const rows=ref<ResourceRow[]>([]),query=ref(''),busy=ref(false),error=ref(''),details=ref<ResourceRow>(),editing=ref<ResourceRow>()
const creating=ref(false),publicKey=ref('')
const createLabel=computed(()=>props.kind==='ssh'?'导入公钥':'创建安全组')
const value=ref(''),description=ref(''),saving=ref(false)
const relations=ref<ResourceRow[]>([]),relBusy=ref(false),relError=ref('')
const related=computed(()=>props.kind==='ssh'?Object.entries(relatedColumns.ssh):[])
function rowLabel(row:ResourceRow,key:string){
  if(props.kind==='metal')return row.values.name?.trim()||'未命名裸金属'
  if(props.kind==='ssh')return row.values.name?.trim()||'未命名密钥'
  return row.values[key]||row.id
}
const visible=computed(()=>{
  const q=query.value.trim().toLowerCase()
  return rows.value.filter(row=>{
    if(props.kind==='disk'&&diskType.value!=='all'&&row.values.disk_type!==diskType.value)return false
    if(!q)return true
    const values=[row.id,...columns.value.map(([k])=>field(props.kind,k,row.values[k]))]
    if(props.kind==='disk')values.push(diskInstance(row))
    return values.some(v=>v.toLowerCase().includes(q))
  })
})
const editLabel=computed(()=>props.kind==='backup'?'修改备注':props.kind==='firewall'?'编辑安全组':'重命名')
let alive=true,relRequest=0
const restartHint='请完全退出并重新启动 TermDesk，以启用 VMRack 资源接口。'
const message=(e:unknown)=>/No handler registered for .*vmrack:/.test(errorText(e))?restartHint:errorText(e)
async function load(){
  if(busy.value)return
  busy.value=true;error.value=''
  try{if(!props.api.resources)throw new Error(restartHint)
    const data=await props.api.resources(props.revision,props.account,props.kind)
    if(alive)rows.value=data
  }catch(e){if(alive){notify(message(e),'error');error.value='资源列表未加载，可刷新重试。';rows.value=[]}}
  finally{if(alive)busy.value=false}
}
async function showDetails(row:ResourceRow){
  if(props.kind==='firewall'||props.kind==='metal'){selectedResource.value=row;return}
  details.value=row
  if(!related.value.length)return
  const n=++relRequest
  relBusy.value=true;relError.value='';relations.value=[]
  try{const result=await props.api.resources(props.revision,props.account,props.kind,row.id);if(alive&&relRequest===n)relations.value=result}
  catch(e){if(alive&&relRequest===n){notify(message(e),'error');relError.value='未加载关联记录。'}}
  finally{if(alive&&relRequest===n)relBusy.value=false}
}
function startCreate(){creating.value=true;editing.value=undefined;value.value='';description.value='';publicKey.value=''}
function closeForm(){creating.value=false;editing.value=undefined;publicKey.value=''}
function edit(row:ResourceRow){editing.value=row;value.value=row.values[props.kind==='backup'?'remark':'name']||'';description.value=row.values.description||''}
async function save(){
  if((!creating.value&&!editing.value)||saving.value)return
  saving.value=true
  try{
    if(creating.value&&(props.kind==='ssh'||props.kind==='firewall')){
      if(!props.api.createResource)throw new Error(restartHint)
      await props.api.createResource(props.revision,props.account,props.kind,{name:value.value.trim(),...(props.kind==='ssh'?{publicKey:publicKey.value}:{description:description.value})})
    }else if(editing.value){
      if(!props.api.editResource)throw new Error(restartHint)
      await props.api.editResource(props.revision,props.account,props.kind,editing.value.id,{value:value.value.trim(),...(props.kind==='firewall'?{description:description.value}:{})})
    }else return
    if(!alive)return
    closeForm();notify('操作指令已提交');await load()
  }catch(e){if(alive)notify(message(e),'error')}
  finally{if(alive)saving.value=false}
}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
<VmrackMetalDetail v-if="kind==='metal'&&selectedResource" :key="selectedResource.id" :row="selectedResource" :api="api" :account="account" :revision="revision"
  @back="selectedResource=undefined" @updated="updateResource"/>
<VmrackFirewallDetail v-else-if="kind==='firewall'&&selectedResource" :key="selectedResource.id" :group="selectedResource" :api="api" :account="account" :revision="revision"
  @back="selectedResource=undefined" @updated="updateResource"/>
<template v-else>
<header class="resource-head"><h1>{{spec.title}}</h1><div class="tools"><slot name="tools"/><Button v-if="kind==='ssh'||kind==='firewall'" size="sm" :disabled="saving||busy" @click="startCreate"><Plus/>{{createLabel}}</Button><Button size="sm" :disabled="busy||saving" @click="load"><RotateCw/>刷新列表</Button></div></header>
<div class="resource-box">
  <div class="filters">
    <Select v-if="kind==='disk'" v-model="diskType" class="disk-filter" label="磁盘类型" :options="diskTypes"/>
    <label><Search/><input v-model="query" :aria-label="'搜索'+spec.title" :placeholder="kind==='ssh'?'搜索密钥名称或公钥指纹':kind==='disk'?'搜索云硬盘名称或挂载实例':kind==='metal'?'搜索名称、公网 IP 或系统':'搜索名称、ID 或属性'" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
    <span v-if="!busy&&!error">{{visible.length}} 项</span>
  </div>
  <p v-if="busy" class="empty" role="status">正在读取{{spec.title}}…</p>
  <p v-else-if="error" class="empty error" role="alert">{{error}}</p>
  <p v-else-if="!visible.length" class="empty">{{query?'没有匹配的资源':'当前账号暂无'+(kind==='disk'&&diskType!=='all'?diskTypes.find(t=>t.value===diskType)?.label:spec.title)}}</p>
  <div v-else class="scroll"><table :class="{'ssh-keys':kind==='ssh','disk-list':kind==='disk','metal-list':kind==='metal'}"><thead><tr><th v-for="[k,label] in columns" :key="k">{{label}}</th><th class="action-column">操作</th></tr></thead>
    <tbody><tr v-for="row in visible" :key="row.id">
      <td v-for="([k],i) in columns" :key="k"><template v-if="i===0"><button class="link" :title="kind==='metal'?rowLabel(row,k):undefined" @click="showDetails(row)">{{rowLabel(row,k)}}</button><small v-if="kind!=='ssh'&&kind!=='disk'&&kind!=='metal'&&row.values[k]">{{row.id}}</small></template>
        <VmrackMetalAddresses v-else-if="k==='public_ips'" :value="row.values[k]" :query="query"/>
        <span v-else-if="kind==='metal'&&k==='os'" class="metal-os" :title="row.values[k]">{{field(kind,k,row.values[k])}}</span>
        <span v-else-if="kind==='metal'&&k==='status'" class="metal-state" :data-status="row.values[k]">{{field(kind,k,row.values[k])}}</span>
        <template v-else-if="kind==='disk'&&k==='server_id'">{{diskInstance(row)}}</template>
        <button v-else-if="k==='auto_renew'&&row.values.disk_type==='2'&&row.values[k]" class="auto-renew" role="switch"
          :aria-label="'自动续费 '+rowLabel(row,'name')" :aria-checked="row.values[k]==='true'" @click="diskAction={disk:row,operation:'autoRenew'}"/>
        <time v-else-if="kind==='disk'&&k==='expire_at'" :title="field(kind,k,row.values[k])">{{field(kind,k,row.values[k]).split(' ')[0]}}</time>
        <code v-else-if="k==='fingerprint'">{{field(kind,k,row.values[k])}}</code>
        <template v-else>{{field(kind,k,row.values[k])}}</template></td>
      <td><div class="actions">
        <template v-if="kind==='disk'&&row.values.disk_type==='2'">
          <ActionTip v-if="diskAttachment(row.values)==='attach'" label="挂载云硬盘"><Button size="icon-sm" variant="ghost" :aria-label="'挂载 '+rowLabel(row,'name')" @click="diskAction={disk:row,operation:'attach'}"><Link2/></Button></ActionTip>
          <ActionTip v-else-if="diskAttachment(row.values)==='detach'" label="卸载云硬盘"><Button size="icon-sm" variant="ghost" :aria-label="'卸载 '+rowLabel(row,'name')" @click="diskAction={disk:row,operation:'detach'}"><Unlink2/></Button></ActionTip>
          <ActionTip label="续费云硬盘"><Button size="icon-sm" variant="ghost" :aria-label="'续费 '+rowLabel(row,'name')" @click="diskAction={disk:row,operation:'renewal'}"><CalendarClock/></Button></ActionTip>
        </template>
        <ActionTip :label="editLabel"><Button variant="ghost" size="icon-sm" :aria-label="editLabel+' '+rowLabel(row,'name')" @click="edit(row)"><Pencil/></Button></ActionTip>
      </div></td>
    </tr></tbody></table></div>
</div>
<template v-if="diskAction">
  <VmrackRenewalDialog v-if="diskAction.operation==='renewal'" :target="{resource:'disk',id:diskAction.disk.id,name:diskAction.disk.values.name||'数据盘',expires:diskAction.disk.values.expire_at}"
    :api="api" :revision="revision" :account="account" @close="diskAction=undefined" @submitted="diskSubmitted"/>
  <VmrackDiskCommand v-else :disk="diskAction.disk" :operation="diskAction.operation" :server-name="serverNames.get(diskAction.disk.values.server_id)"
    :api="api" :revision="revision" :account="account" @close="diskAction=undefined" @submitted="diskSubmitted"/>
</template>
<Dialog :open="!!details" :title="spec.title+'详情'" wide @update:open="!$event&&(details=undefined)">
  <template v-if="details"><dl><dt>资源 ID</dt><dd>{{details.id}}</dd><template v-for="(label,k) in {...spec.columns,...spec.extra,created_at:'创建时间'}" :key="k"><dt>{{label}}</dt><dd>{{field(kind,String(k),details.values[k])}}</dd></template></dl>
  <section v-if="related.length"><h3>已绑定服务器</h3>
    <p v-if="relBusy" role="status">正在读取…</p><p v-else-if="relError" role="alert">{{relError}} <Button size="sm" @click="showDetails(details)">重试</Button></p>
    <div v-else-if="relations.length" class="scroll"><table><thead><tr><th v-for="[k,label] in related" :key="k">{{label}}</th></tr></thead><tbody><tr v-for="r in relations" :key="r.id"><td v-for="[k] in related" :key="k">{{field(kind,k,r.values[k])}}</td></tr></tbody></table></div><p v-else>暂无记录</p>
  </section></template>
</Dialog>
<Dialog :open="creating||!!editing" :busy="saving" :title="creating?createLabel:editLabel" :description="editing?'资源 ID '+editing.id:undefined" @update:open="!$event&&closeForm()">
  <form id="vm-resource-edit" class="host-form" @submit.prevent="save"><label>{{kind==='backup'?'备注':'名称'}}<Input v-model="value" :label="kind==='backup'?'备注':'名称'" :required="kind!=='backup'" :disabled="saving"/></label>
    <label v-if="creating&&kind==='ssh'">OpenSSH 公钥<Input v-model="publicKey" label="OpenSSH 公钥" placeholder="ssh-ed25519 AAAA…" required :disabled="saving" autocomplete="off"/></label>
    <label v-if="kind==='firewall'">安全组说明<Input v-model="description" label="安全组说明" :disabled="saving"/></label>
  </form><template #footer><Button :disabled="saving" @click="closeForm">取消</Button><Button variant="primary" form="vm-resource-edit" type="submit" :disabled="saving">{{saving?'正在保存…':creating?createLabel:'保存修改'}}</Button></template>
</Dialog>
</template>
</template>
<style scoped src="./vmrackResourceList.css"></style>
<style scoped>
.tools{display:flex;flex-wrap:wrap;justify-content:flex-end;margin-left:auto;gap:8px}.resource-head,.filters{display:flex;align-items:center;gap:12px}.resource-head{justify-content:space-between;margin-bottom:16px;flex-wrap:wrap}.resource-head svg,.filters svg,.resource-box button svg{width:15px;height:15px}
.resource-box{border:1px solid var(--toolbar-divider);border-radius:12px;background:var(--card);overflow:hidden}
.filters{padding:12px 16px;font-size:12px;color:var(--muted-foreground)}.filters label{display:flex;align-items:center;gap:8px;background:var(--control-background);padding:0 10px;height:32px;border-radius:6px;width:min(260px,75%)}.filters label:focus-within{outline:2px solid var(--primary)}.filters input{appearance:none;border:0;outline:0;font:inherit;width:100%;min-width:0;color:var(--foreground);background:transparent}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}th,td{padding:10px 14px;border-top:1px solid var(--toolbar-divider);overflow-wrap:anywhere}th{font-weight:500;font-size:12px;background:var(--control-background);white-space:nowrap;color:var(--muted-foreground)}
small{display:block;color:var(--muted-foreground);font-size:11px;margin-top:3px}.empty{padding:26px 16px;text-align:center;color:var(--muted-foreground)}.error{color:var(--destructive);overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:9px 18px;font-size:13px}dt{color:var(--muted-foreground)}dd{margin:0;overflow-wrap:anywhere;user-select:text}
.filters :deep(.disk-filter){width:112px;flex-shrink:0;height:32px;min-height:32px;font-size:12px}
.filters>span{margin-left:auto;white-space:nowrap}
.metal-list{table-layout:fixed;min-width:708px}
.metal-list th:first-child{width:23%}
.metal-list th:nth-child(2){width:max(222px,27%)}
.metal-list th:nth-child(4){width:100px}
.metal-list td{padding-block:8px;white-space:nowrap}
.metal-list .link,.metal-os{display:block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0}
.metal-state{display:flex;align-items:center;gap:7px}
.metal-state::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--muted-foreground)}
.metal-state[data-status="1"]::before{background:var(--success)}
.metal-state:is([data-status="2"],[data-status="3"],[data-status="4"],[data-status="6"])::before{background:var(--primary)}
.disk-list th,.disk-list td{padding:9px 12px}
.disk-list td{min-width:72px}
.disk-list td:first-child{min-width:126px}
.disk-list time{white-space:nowrap;font-variant-numeric:tabular-nums}
.auto-renew{display:flex;align-items:center;width:32px;height:18px;border-radius:10px;padding:2px;background:var(--muted-foreground)}
.auto-renew::before{content:'';width:14px;height:14px;border-radius:50%;background:white}
.auto-renew[aria-checked=true]{background:var(--primary);justify-content:flex-end}
.ssh-keys th:first-child{width:22%}
.ssh-keys code{font:12px/1.5 'Source Code Pro',monospace;user-select:text}
.ssh-keys td:nth-last-child(2){white-space:nowrap;font-variant-numeric:tabular-nums}
</style>
