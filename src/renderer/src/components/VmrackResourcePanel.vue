<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref} from 'vue'
import {RotateCw,Search,Pencil,Plus} from '@lucide/vue'
import type {VmrackApi} from '../../../shared/vmrack'
import {resourceTypes,relatedColumns,displayResourceField as field,type ResourceKind,type ResourceRow} from '../../../shared/vmrackResources'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'
const props=defineProps<{api:VmrackApi;revision:string;account:string;kind:ResourceKind}>()
const spec=computed(()=>resourceTypes[props.kind]),columns=computed(()=>Object.entries(spec.value.columns))
const rows=ref<ResourceRow[]>([]),query=ref(''),busy=ref(false),error=ref(''),details=ref<ResourceRow>(),editing=ref<ResourceRow>()
const creating=ref(false),publicKey=ref('')
const createLabel=computed(()=>props.kind==='ssh'?'导入公钥':'创建安全组')
const value=ref(''),description=ref(''),saving=ref(false)
const relations=ref<ResourceRow[]>([]),relBusy=ref(false),relError=ref('')
const related=computed(()=>props.kind==='firewall'||props.kind==='ssh'?Object.entries(relatedColumns[props.kind]):[])
const visible=computed(()=>{const q=query.value.trim().toLowerCase();return rows.value.filter(r=>[r.id,...columns.value.map(([k])=>field(props.kind,k,r.values[k]))].some(v=>v.toLowerCase().includes(q)))})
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
<header class="resource-head"><h1>{{spec.title}}</h1><div class="tools"><slot name="tools"/><Button v-if="kind==='ssh'||kind==='firewall'" size="sm" :disabled="saving||busy" @click="startCreate"><Plus/>{{createLabel}}</Button><Button size="sm" :disabled="busy||saving" @click="load"><RotateCw/>刷新列表</Button></div></header>
<div class="resource-box">
  <div class="filters"><label><Search/><input v-model="query" :aria-label="'搜索'+spec.title" placeholder="搜索名称、ID 或属性"/></label><span v-if="!busy&&!error">{{visible.length}} 项</span></div>
  <p v-if="busy" class="empty" role="status">正在读取{{spec.title}}…</p>
  <p v-else-if="error" class="empty error" role="alert">{{error}}</p>
  <p v-else-if="!visible.length" class="empty">{{query?'没有匹配的资源':'当前账号暂无'+spec.title}}</p>
  <div v-else class="scroll"><table><thead><tr><th v-for="[k,label] in columns" :key="k">{{label}}</th><th>操作</th></tr></thead>
    <tbody><tr v-for="row in visible" :key="row.id">
      <td v-for="([k],i) in columns" :key="k"><template v-if="i===0"><button class="link" @click="showDetails(row)">{{row.values[k]||row.id}}</button><small v-if="row.values[k]">{{row.id}}</small></template>
        <template v-else>{{field(kind,k,row.values[k])}}</template></td>
      <td><Button variant="ghost" size="sm" :aria-label="editLabel+' '+(row.values.name||row.id)" @click="edit(row)"><Pencil/>{{editLabel}}</Button></td>
    </tr></tbody></table></div>
</div>
<Dialog :open="!!details" :title="spec.title+'详情'" wide @update:open="!$event&&(details=undefined)">
  <template v-if="details"><dl><dt>资源 ID</dt><dd>{{details.id}}</dd><template v-for="(label,k) in {...spec.columns,...spec.extra,created_at:'创建时间'}" :key="k"><dt>{{label}}</dt><dd>{{field(kind,String(k),details.values[k])}}</dd></template></dl>
  <section v-if="related.length"><h3>{{kind==='ssh'?'已绑定服务器':'安全组规则'}}</h3>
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
<style scoped>
.tools{display:flex;flex-wrap:wrap;justify-content:flex-end;margin-left:auto;gap:8px}.resource-head,.filters{display:flex;align-items:center;justify-content:space-between;gap:12px}.resource-head{margin-bottom:16px;flex-wrap:wrap}.resource-head svg,.filters svg,.resource-box button svg{width:15px;height:15px}
.resource-box{border:1px solid var(--toolbar-divider);border-radius:12px;background:var(--card);overflow:hidden}
.filters{padding:12px 16px;font-size:12px;color:var(--muted-foreground)}.filters label{display:flex;align-items:center;gap:8px;background:var(--control-background);padding:0 10px;height:32px;border-radius:6px;width:min(260px,75%)}.filters label:focus-within{outline:2px solid var(--primary)}.filters input{appearance:none;border:0;outline:0;font:inherit;width:100%;min-width:0;color:var(--foreground);background:transparent}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}th,td{padding:10px 14px;border-top:1px solid var(--toolbar-divider);overflow-wrap:anywhere}th{font-weight:500;font-size:12px;background:var(--control-background);white-space:nowrap;color:var(--muted-foreground)}
.link{color:var(--primary);text-align:left;overflow-wrap:anywhere}.link:hover{text-decoration:underline}small{display:block;color:var(--muted-foreground);font-size:11px;margin-top:3px}.empty{padding:26px 16px;text-align:center;color:var(--muted-foreground)}.error{color:var(--destructive);overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:9px 18px;font-size:13px}dt{color:var(--muted-foreground)}dd{margin:0;overflow-wrap:anywhere;user-select:text}
</style>
