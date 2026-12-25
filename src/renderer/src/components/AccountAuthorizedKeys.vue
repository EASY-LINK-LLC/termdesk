<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { KeyRound, Plus } from '@lucide/vue'
import type { AccountKeySnapshot, AuthorizedAccountKey } from '../../../shared/linuxAccount'
import { accountLoginKeys, type CredentialMeta } from '../../../shared/vault'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Select from './ui/Select.vue'
import { notify } from '../tips'
import { errorText } from './operations/client'

const props=defineProps<{session:string; temporary?:boolean; username:string; endpoint:string; visible:boolean; refresh:number; permitted:boolean; checking:boolean; admin:'enabled'|'disabled'|'loading'|'unknown'; keys:CredentialMeta[]; keysLoading:boolean}>()
const emit=defineEmits<{busy:[value:boolean]; settled:[]}>()
const snapshot=ref<AccountKeySnapshot>(), loading=ref(false), failure=ref(''), saving=ref(false)
const review=ref(false),enableAdmin=ref(false)
const added=ref<string[]>([]),removed=ref<string[]>([])
let revision=0, mounted=true
onBeforeUnmount(()=>{mounted=false;revision++})
const local=computed(()=>props.keys.filter(k=>k.fingerprint))
const byFingerprint=computed(()=>new Map(local.value.map(k=>[k.fingerprint!,k])))
const installed=computed(()=>snapshot.value?.keys??[])
const candidates=computed(()=>local.value.filter((k,i,a)=>a.findIndex(x=>x.fingerprint===k.fingerprint)===i))
const addOptions=computed(()=>candidates.value
  .filter(k=>!isInstalled(k.fingerprint!))
  .map(k=>({value:k.id,label:k.name+' · '+k.fingerprint!.slice(-10)})))
const byId=computed(()=>new Map(candidates.value.map(key=>[key.id,key])))
const addedKeys=computed(()=>added.value.flatMap(id=>byId.value.get(id)??[]))
const loginNames=computed(()=>accountLoginKeys(added.value).map(id=>{
  const key=byId.value.get(id)
  return key?.name || key?.fingerprint?.slice(-10)
}).join('、'))
const existingAdminKeys=computed(()=>installed.value.filter(k=>!k.restricted&&!removed.value.includes(k.fingerprint)).flatMap(k=>byFingerprint.value.get(k.fingerprint)??[]))
const grants=computed(()=>enableAdmin.value&&props.admin==='disabled'?[...existingAdminKeys.value,...addedKeys.value]:addedKeys.value)
const remaining=computed(()=>installed.value.filter(k=>!k.restricted&&!removed.value.includes(k.fingerprint)).length)
const changeCount=computed(()=>addedKeys.value.length+removed.value.length+Number(enableAdmin.value))
const ready=computed(()=>snapshot.value && changeCount.value && props.permitted && !props.checking && !loading.value && !props.keysLoading && !saving.value && ['enabled','disabled'].includes(props.admin) && (!enableAdmin.value||grants.value.length))
function name(k:AuthorizedAccountKey){return byFingerprint.value.get(k.fingerprint)?.name || k.algorithm+' 公钥'}
function isInstalled(fp:string){return installed.value.some(k=>k.fingerprint===fp)}
function toggleRemove(k:AuthorizedAccountKey){
  if(removed.value.includes(k.fingerprint))removed.value=removed.value.filter(fp=>fp!==k.fingerprint)
  else if(!k.restricted&&remaining.value>1)removed.value.push(k.fingerprint)
}
function undoAdd(id:string){added.value=added.value.filter(x=>x!==id)}
function reset(){added.value=[];removed.value=[];enableAdmin.value=false;review.value=false}
async function load(){
  const n=++revision
  reset();snapshot.value=undefined;failure.value='';loading.value=props.visible
  if(!props.visible)return
  try{const s=await window.termdesk!.ssh.listAuthorizedAccountKeys(props.session);if(n===revision)snapshot.value=s}
  catch(e){if(n===revision)failure.value=errorText(e)}
  finally{if(n===revision)loading.value=false}
}
watch(()=>[props.session,props.username,props.visible,props.refresh],load,{immediate:true})
watch(()=>props.keys,()=>{if(!saving.value){review.value=false;added.value=added.value.filter(id=>local.value.some(k=>k.id===id))}})
watch(()=>props.admin,()=>{review.value=false;enableAdmin.value=false})
async function apply(){
  if(!ready.value||!review.value||!snapshot.value)return
  const keys=grants.value, remove=[...removed.value], session=props.session,username=props.username
  const fingerprints=keys.map(k=>k.fingerprint!), before=snapshot.value.revision
  const current=()=>mounted && props.visible && session===props.session && username===props.username
  let reloaded=false
  saving.value=true;emit('busy',true)
  try {
    await window.termdesk!.ssh.configureLoginAccount(session,username,keys.map(k=>k.id),enableAdmin.value,{addedIds:addedKeys.value.map(k=>k.id),revision:before,remove,fingerprints,adminEnabled:props.admin==='enabled'})
    if(!current())return
    await load();reloaded=true
    if(!current())return
    if(!snapshot.value || remove.some(isInstalled) || fingerprints.some(fp=>!isInstalled(fp)))throw new Error('变更已提交，未能核对服务器上的公钥，请刷新重试')
    notify(username+' 的账户配置已更新')
  }catch(e){if(current()){notify(errorText(e),'error');if(!reloaded)await load()}}
  finally{saving.value=false;emit('busy',false);if(current())emit('settled')}
}
</script>
<template>
<section class="managed-keys">
  <div class="keys-head"><h3>已授权公钥 <span v-if="snapshot">{{installed.length}} 把</span></h3>
    <Select v-model:selected-values="added" class="add-keys" wide-menu label="添加公钥" :options="addOptions" :disabled="!snapshot||saving||keysLoading">
      <template #value><span class="add-label"><Plus aria-hidden="true"/>添加</span></template>
      <template #empty><p class="empty-options" role="status">{{candidates.length?'匹配的公钥均已授权':'没有与 '+username+' 匹配的本地公钥'}}</p></template>
    </Select>
  </div>
  <p v-if="loading">正在读取服务器上的公钥…</p><p v-else-if="failure" role="alert">{{failure}} <Button size="sm" @click="load">重试</Button></p>
  <div v-else-if="snapshot" class="key-list">
    <p v-if="!installed.length&&!addedKeys.length">此账户的 authorized_keys 中没有公钥。</p>
    <div v-for="k in installed" :key="k.fingerprint" class="key-row"><KeyRound/><div>{{name(k)}} <em v-if="removed.includes(k.fingerprint)">待移除</em><small>{{k.fingerprint}}</small></div>
      <Button size="sm" variant="ghost" :disabled="saving||k.restricted||!removed.includes(k.fingerprint)&&remaining<=1" :class="{danger:!removed.includes(k.fingerprint)}" @click="toggleRemove(k)">{{k.restricted?'受限条目':removed.includes(k.fingerprint)?'撤销':'移除'}}</Button></div>
    <div v-for="k in addedKeys" :key="k.id" class="key-row"><KeyRound/><div>{{k.name}} <span>待添加</span><small>{{k.fingerprint}}</small></div><Button size="sm" variant="ghost" :disabled="saving" @click="undoAdd(k.id)">撤销</Button></div>
  </div>
  <p v-if="snapshot&&installed.length&&remaining<=1" class="hint">请保留一把原有登录公钥。更换最后一把前，请先添加新钥并验证登录。</p>
  <h3>{{username}} 的管理员权限</h3>
  <label v-if="admin==='disabled'" class="key-row key-list"><span>启用 sudo 和 su</span><input v-model="enableAdmin" type="checkbox" :disabled="saving||!existingAdminKeys.length&&!addedKeys.length"/></label>
  <p v-else class="key-list">{{admin==='enabled'?'sudo 和 su 已启用，公钥变更将同步更新提权授权。':admin==='loading'?'正在读取权限配置…':'未能读取提权配置，请刷新重试。'}}</p>
  <Button type="button" variant="primary" :disabled="!ready" @click="review=true">{{saving?'正在应用…':'应用账户配置'}}{{changeCount?' · '+changeCount+' 项变更':''}}</Button>
  <Dialog v-model:open="review" title="确认账户配置" :description="endpoint" :busy="saving">
    <div class="key-review">
      <div v-for="k in addedKeys" :key="k.id">新增授权 · {{k.name}}<small>{{k.fingerprint}}</small></div>
      <div v-for="k in installed.filter(k=>removed.includes(k.fingerprint))" :key="k.fingerprint">移除授权 · {{name(k)}}<small>{{k.fingerprint}}</small></div>
      <p v-if="addedKeys.length&&!temporary">验证登录成功后，主机登录凭据将更新为 {{loginNames}}。</p>
      <div v-if="enableAdmin">启用 sudo 和 su。授权公钥：{{grants.map(k=>k.name).join('、')}}。</div>
      <p v-if="removed.length">仅撤销此账户在 authorized_keys 和 TermDesk 提权配置中对应的授权。本地凭据及已建立的 SSH 会话保留。</p>
      <p v-else-if="admin==='enabled'">新增公钥将继承此账户的 sudo 和 su 权限。</p>
    </div>
    <template #footer><Button :disabled="saving" @click="review=false">返回修改</Button><Button :disabled="!ready" :variant="removed.length?'destructive':'primary'" @click="apply">{{saving?'正在应用…':'确认应用'}}</Button></template>
  </Dialog>
</section>
</template>
<style scoped>
.managed-keys,.key-review{display:grid;gap:8px}.keys-head,.key-row{display:flex;align-items:center;justify-content:space-between;gap:7px}.managed-keys h3{font-size:12px;color:var(--muted-foreground);margin:5px 0 0}.keys-head h3{margin:0}.keys-head span{font-weight:400}.key-list{border:1px solid var(--border);border-radius:9px;background:var(--muted);overflow:hidden}.key-list>p,p.key-list,.key-row{padding:8px}.key-row+.key-row{border-top:1px solid var(--border)}.key-row>div{min-width:0;flex:1;overflow-wrap:anywhere}.key-row>svg{width:15px;flex:none}.key-row .button{flex:none}.key-row .danger,.key-row em,p[role=alert]{color:var(--destructive)}.key-row em{font-style:normal}.key-row span{color:var(--primary)}small,.hint{display:block;color:var(--muted-foreground);font-size:11px;overflow-wrap:anywhere}small{font-family:ui-monospace,monospace}.managed-keys p,.key-review p{margin:0}.key-review>div+div{border-top:1px solid var(--border);padding-top:8px}
.keys-head :deep(.add-keys){width:auto;min-height:28px;height:28px;padding:0 6px;border-color:transparent;background:transparent;color:var(--primary)}
.keys-head :deep(.add-keys:hover){background:var(--muted)}
.add-label{display:inline-flex;align-items:center;gap:4px}.add-label svg{width:14px;height:14px}
.empty-options{padding:8px;margin:0;color:var(--muted-foreground)}
</style>
