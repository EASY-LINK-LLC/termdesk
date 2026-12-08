<script setup lang="ts">
import {computed,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {ArrowLeft,ArrowRight,Ellipsis,MapPin,Cloud,RotateCw,Trash2,Search,Plus,Check,ExternalLink} from '@lucide/vue'
import {indexPlatformHosts,type VmrackAccounts,type VmrackServer} from '../../../shared/vmrack'
import type {Host} from '../../../shared/model'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import Select from './ui/Select.vue'
import Input from './ui/Input.vue'
import HostSystemIcon from './HostSystemIcon.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'
const props=defineProps<{hosts:Host[];groups:{value:string;label:string}[];commit:(rows:VmrackServer[],group:string,protocol:'ssh'|'rdp')=>Promise<number>;readonly:boolean}>()
const api=window.termdesk?.vmrack
const saved=ref<VmrackAccounts>({revision:'',accounts:[]})
const consoleId=ref('')
const profile=computed(()=>saved.value.accounts.find(account=>account.revision===consoleId.value))
const removalId=ref('')
const removalAccount=computed(()=>saved.value.accounts.find(account=>account.revision===removalId.value))
const accountList=computed(()=>[...saved.value.accounts].sort((a,b)=>
  a.account.localeCompare(b.account,'zh-CN')||a.revision.localeCompare(b.revision)))
const alias=ref(''),removing=ref(false),servers=ref<VmrackServer[]>([])
const access=ref(''),secret=ref(''),query=ref(''),group=ref(''),selection=ref<string[]>([])
const setup=ref(false),busy=ref(false),loaded=ref(false),error=ref(''),formError=ref('')
let epoch=0,unlisten:(()=>void)|undefined
const protocol=ref<'ssh'|'rdp'>('ssh')
const labels=['未指定','运行中','创建中','重启中','关机中','已关机','开机中','待回收']
const groupsById=computed(()=>new Map(props.groups.map(g=>[g.value,g.label])))
const rows=computed(()=>{
  const index=indexPlatformHosts(props.hosts)
  return servers.value.map(server=>{
    const host=index.find(server,protocol.value)
    return {server,added:host?(groupsById.value.get(host.group)??'未分组'):'',selectable:!host&&!!server.address}
  })
})
const visible=computed(()=>{const q=query.value.trim().toLowerCase();return rows.value.filter(({server})=>[server.name,server.address].some(v=>v.toLowerCase().includes(q)))})
const candidates=computed(()=>visible.value.filter(row=>row.selectable).map(row=>row.server.id))
const chosen=computed(()=>new Set(selection.value))
const picked=computed(()=>rows.value.filter(row=>row.selectable&&chosen.value.has(row.server.id)).map(row=>row.server))
const all=computed(()=>!!candidates.value.length&&candidates.value.every(id=>chosen.value.has(id)))
const some=computed(()=>candidates.value.some(id=>chosen.value.has(id)))
function toggleAll(){
  const next=new Set(selection.value)
  for(const id of candidates.value){if(all.value)next.delete(id);else next.add(id)}
  selection.value=[...next]
}
function openSetup(){alias.value='';formError.value='';access.value='';secret.value='';setup.value=true}
watch(setup,open=>{if(!open){secret.value='';access.value='';formError.value=''}})
watch(groupsById,groups=>{if(!groups.has(group.value))group.value=''})
async function load(configure=false){
  if(!api||busy.value)return
  const request=++epoch
  busy.value=true;error.value='';formError.value=''
  try{
    const result=await api.list(saved.value.revision,configure?{region:'la',alias:alias.value.trim(),accessKey:access.value.trim(),secretKey:secret.value}:consoleId.value)
    if(request!==epoch)return
    const {servers:list,...account}=result
    saved.value=account;servers.value=list;selection.value=[];loaded.value=true
    if(configure){consoleId.value=account.accounts[0].revision;query.value='';setup.value=false}
  }catch(e){
    if(request!==epoch)return
    if(configure)formError.value=errorText(e)
    else{error.value=errorText(e);servers.value=[];selection.value=[];loaded.value=false}
  }finally{if(request===epoch)busy.value=false}
}
async function sync(){
  const request=++epoch
  setup.value=false;removing.value=false;servers.value=[];query.value='';selection.value=[];loaded.value=false;error.value=''
  if(!api){error.value='请在 TermDesk 桌面版连接 VMRack';return}
  busy.value=true
  try{
    const value=await api.connection()
    if(request!==epoch)return
    saved.value=value;busy.value=false
    if(profile.value)await load()
    else consoleId.value=''
  }catch(e){if(request===epoch){error.value=errorText(e);busy.value=false}}
}
function selectAccount(id:string){
  if(!api||busy.value)return
  consoleId.value=id
  void load()
}
function showAccounts(){
  if(!consoleId.value)return
  consoleId.value=''
  void sync()
}
defineExpose({showAccounts})
function confirmRemoval(id:string){
  removalId.value=id;formError.value='';removing.value=true
}
async function disconnect(){
  if(!api||!removalAccount.value||busy.value)return
  const request=++epoch
  busy.value=true
  try{
    await api.disconnect(saved.value.revision,removalId.value)
    if(request===epoch)await sync()
  }catch(e){if(request===epoch){notify(errorText(e),'error');busy.value=false}}
}
async function add(){
  if(!picked.value.length||props.readonly||busy.value)return
  const request=++epoch
  busy.value=true
  try{const n=await props.commit(picked.value,group.value,protocol.value);if(request!==epoch)return;selection.value=[];notify(n?'已加入 '+n+' 台主机':'所选服务器已在主机库中','success')}
  catch(e){if(request===epoch)notify(errorText(e),'error')}
  finally{if(request===epoch)busy.value=false}
}
onMounted(()=>{unlisten=api?.onChange(sync);void sync()})
onBeforeUnmount(()=>{epoch++;unlisten?.();secret.value=''})
</script>
<template>
<section class="vm-page" :class="{'vm-account-page':!profile}">
<header v-if="!profile" class="library-toolbar library-actions">
  <Button :disabled="busy||!api" @click="openSetup"><Plus aria-hidden="true"/>添加账号</Button>
</header>
<header v-else class="vm-heading">
  <div>
    <Button class="vm-back" size="sm" variant="ghost" @click="showAccounts"><ArrowLeft/>返回账号列表</Button>
    <h1>VMRack 控制台</h1><p>{{profile.account}} · 洛杉矶（la）</p>
  </div>
  <div class="vm-actions"><Button size="sm" :disabled="busy" @click="load()"><RotateCw/>刷新服务器</Button></div>
</header>
<p v-if="error" class="op-error" role="alert">{{error}}</p>
<section v-if="!profile" class="vm-accounts" aria-labelledby="vm-accounts-title">
  <h1 id="vm-accounts-title">已保存账号（{{accountList.length}}）</h1>
  <ul v-if="accountList.length" class="vm-account-list">
    <li v-for="account in accountList" :key="account.revision" class="vm-account-card">
      <div class="vm-card-head">
        <span class="vm-cloud"><Cloud aria-hidden="true"/></span>
        <DropdownMenu :items="[{id:'remove',label:'移除账号',icon:Trash2,danger:true,disabled:busy}]" @select="confirmRemoval(account.revision)">
          <Button size="icon-sm" variant="ghost" :disabled="busy" :aria-label="account.account+' 的更多操作'"><Ellipsis/></Button>
        </DropdownMenu>
      </div>
      <h2 :title="account.alias||'VMRack 账号'">{{account.alias||'VMRack 账号'}}</h2>
      <code>{{account.maskedAccessKey}}</code>
      <div class="vm-card-foot">
        <span><MapPin aria-hidden="true"/>洛杉矶</span>
        <button type="button" :disabled="busy" :aria-label="'进入 '+account.account+' 的控制台'" @click="selectAccount(account.revision)">进入控制台<ArrowRight aria-hidden="true"/></button>
      </div>
    </li>
  </ul>
  <div v-else-if="busy" class="vm-empty" role="status">正在读取已保存账号…</div>
  <div v-else-if="!error" class="feature-empty"><div class="feature-icon"><Cloud/></div><h2>暂无已保存账号</h2></div>
</section>
<div v-else-if="busy&&!loaded" class="feature-empty" role="status">正在读取服务器…</div>
<div v-else-if="loaded" class="vm-list">
<div class="vm-filter"><label class="vm-search"><Search/><input v-model="query" aria-label="搜索服务器名称或公网 IP" placeholder="搜索服务器名称或公网 IP"/></label><span>{{visible.length}} 台服务器</span></div>
<div class="vm-table"><table><thead><tr><th class="tick"><input type="checkbox" aria-label="选择当前筛选结果" :indeterminate="some&&!all" :checked="all" :disabled="busy||!candidates.length" @change="toggleAll"/></th><th>服务器名称</th><th>公网 IP</th><th>镜像 ID</th><th>状态</th><th>本地主机库</th></tr></thead><tbody>
<tr v-for="{server,added,selectable} in visible" :key="server.id" :class="{chosen:selectable&&chosen.has(server.id)}"><td class="tick"><input v-model="selection" type="checkbox" :aria-label="'选择 '+server.name" :value="server.id" :disabled="!selectable||busy" :title="added?'已加入主机库':!server.address?'没有可连接的公网 IP':''"/></td>
<td><div class="vm-name"><HostSystemIcon/><strong :title="server.name">{{server.name}}</strong></div></td><td class="ip">{{server.address||'无公网 IP'}}</td><td>{{server.imageId||'—'}}</td><td><span class="state"><i :class="{off:server.status!==1}"/>{{labels[server.status]??'状态未知'}}</span></td><td><span v-if="added" class="added"><Check/>{{added}}</span><span v-else class="subtle">未添加</span></td>
</tr></tbody></table></div>
<p v-if="!visible.length" class="vm-empty">{{query?'没有匹配的服务器':'此账户在当前地域没有服务器'}}</p>
<footer class="vm-foot"><span>已选 <b>{{picked.length}}</b> 台服务器</span><div><label>连接方式</label><Select :model-value="protocol" label="导入连接方式" :options="[{value:'ssh',label:'SSH'},{value:'rdp',label:'RDP'}]" :disabled="busy" @update:model-value="protocol=$event==='rdp'?'rdp':'ssh'"/><label>目标分组</label><Select v-model="group" label="目标分组" :disabled="busy" :options="groups"/><Button variant="primary" size="sm" :disabled="busy||readonly||!picked.length" @click="add"><Plus/>加入主机库</Button></div></footer>
</div></section>
<Dialog v-model:open="setup" :busy="busy" title="添加 VMRack 账号" description="连接成功后，账号密钥将加密保存在工作区数据库中。">
<form id="vmrack-connection" class="host-form vm-form" @submit.prevent="load(true)"><label>账号备注（可选）<Input v-model="alias" label="账号备注" placeholder="例如：生产环境" maxlength="64" :disabled="busy"/></label><label>地域<Select model-value="la" label="地域" :disabled="busy" :options="[{value:'la',label:'洛杉矶（la）'}]"/></label>
<label>Access Key ID<Input v-model="access" label="Access Key ID" placeholder="输入 Access Key ID" autocomplete="off" maxlength="128" :disabled="busy" required/></label>
<label>Secret Key<Input v-model="secret" label="Secret Key" placeholder="输入 Secret Key" type="password" autocomplete="new-password" maxlength="512" :disabled="busy" required/></label>
<button class="vm-help" type="button" @click="api?.developer()"><ExternalLink/>VMRack 开发者中心</button>
<p v-if="formError" class="op-error" role="alert">{{formError}}</p></form>
<template #footer><Button :disabled="busy" @click="setup=false">取消</Button><Button variant="primary" type="submit" form="vmrack-connection" :disabled="!access.trim()||!secret||busy">{{busy?'正在读取…':'连接并保存'}}</Button></template>
</Dialog>
<Dialog v-model:open="removing" :busy="busy" title="移除 VMRack 账号" :description="'从当前工作区移除 '+(removalAccount?.account??'')+' 的已保存密钥？'">
<p v-if="formError" class="op-error" role="alert">{{formError}}</p>
<template #footer><Button :disabled="busy" @click="removing=false">取消</Button><Button variant="destructive" :disabled="busy" @click="disconnect">移除账号</Button></template>
</Dialog>
</template>

<style scoped>
.vm-page{padding:26px 28px;overflow:auto;height:100%;color:var(--foreground);font-size:13px}
.vm-heading{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:21px}
.vm-heading h1{display:block;margin:0;font-size:20px;line-height:28px;letter-spacing:0;font-weight:600}
.vm-heading p{margin:5px 0 0;color:var(--muted-foreground);font-size:12px;line-height:18px}.vm-heading p span{margin:0 4px}
.vm-actions,.vm-foot>div,.vm-name,.state,.added,.vm-help{display:flex;align-items:center;gap:8px}
.vm-actions .button,.vm-foot .button{height:32px;padding:0 12px;font-size:12px}.vm-actions svg,.vm-foot svg{width:14px;height:14px}
.vm-list{border:1px solid var(--toolbar-divider);border-radius:12px;overflow:hidden;background:var(--card)}
.vm-filter{display:flex;align-items:center;justify-content:space-between;padding:14px 17px;color:var(--muted-foreground);font-size:12px}
.vm-search{display:flex;align-items:center;gap:9px;padding:0 10px;height:32px;width:275px;border-radius:7px;background:var(--control-background)}
.vm-search svg{width:15px;height:15px}.vm-search input{width:100%;background:transparent;color:var(--foreground);font:inherit;border:0;outline:0}
.vm-list table{width:100%;border-collapse:collapse;table-layout:auto}.vm-list thead{background:var(--control-background)}
.vm-list td,.vm-list th{text-align:left;padding:0 14px;font-size:13px;font-weight:400;height:56px;border-top:1px solid var(--toolbar-divider);white-space:nowrap}
.vm-list th{height:35px;color:var(--muted-foreground);font-size:12px}
.vm-list .tick{width:42px;padding-left:16px;padding-right:4px}
.vm-list tr.chosen{background:color-mix(in srgb,var(--primary) 9%,var(--card))}
.vm-name{gap:10px}.vm-name strong{font-weight:550}.vm-name :deep(.system-icon){width:30px;height:30px;border-radius:8px}.vm-name :deep(img){width:19px;height:19px}
.ip{font-family:'Source Code Pro',ui-monospace,monospace;font-variant-numeric:tabular-nums}
.state{gap:7px}.state i{width:6px;height:6px;background:var(--success);border-radius:50%}.state i.off{background:var(--muted-foreground)}.subtle,.added{color:var(--muted-foreground)}.added svg{width:14px;height:14px}
.vm-foot{display:flex;align-items:center;justify-content:space-between;gap:15px;padding:14px 16px;border-top:1px solid var(--toolbar-divider);font-size:12px}.vm-foot b{font-weight:600}.vm-foot label{color:var(--muted-foreground)}.vm-foot :deep(.termdesk-select-trigger){width:112px;height:32px;font-size:12px}
.vm-help{font-size:12px;line-height:18px;color:var(--primary)}.vm-help svg{width:13px;height:13px}.vm-form{gap:16px}
.op-error{white-space:pre-wrap;overflow-wrap:anywhere;max-height:32vh;overflow:auto}
.vm-table{overflow:auto}.vm-page{min-width:0;flex:1}
.tick input{width:15px;height:15px;accent-color:var(--primary);vertical-align:middle}
.vm-empty{padding:18px;text-align:center;color:var(--muted-foreground)}
.vm-account-page{display:flex;flex-direction:column;padding:0;min-height:0;overflow:hidden}
.vm-account-page>.op-error{margin:12px 22px 0}
.vm-accounts{flex:1;overflow:auto;padding:16px 22px 22px}
.vm-accounts h1{margin:0 0 12px;font-size:13px;font-weight:500;line-height:20px;color:var(--muted-foreground)}
.vm-account-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:14px;list-style:none;margin:0;padding:0}
.vm-account-card{min-width:0;border:1px solid var(--toolbar-divider);border-radius:12px;background:var(--card);padding:16px 20px 10px}
.vm-card-head,.vm-card-foot{display:flex;align-items:center;justify-content:space-between;gap:8px}
.vm-card-head{align-items:flex-start}
.vm-card-head .button{color:var(--muted-foreground)}
.vm-cloud{display:grid;place-items:center;width:46px;height:46px;border-radius:10px;color:var(--primary);background:color-mix(in srgb,var(--primary) 14%,var(--card))}
.vm-cloud svg{width:24px;height:24px}
.vm-account-card h2{margin:12px 0 4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:17px;line-height:24px;font-weight:600}
.vm-account-card code{font:13px/20px 'Source Code Pro',ui-monospace,monospace;color:var(--muted-foreground)}
.vm-card-foot{border-top:1px solid var(--toolbar-divider);margin-top:15px;padding-top:4px}
.vm-card-foot span,.vm-card-foot button{display:inline-flex;align-items:center;gap:6px;font-size:13px}
.vm-card-foot span{color:var(--muted-foreground)}
.vm-card-foot button{min-height:34px;color:var(--primary);border-radius:5px}
.vm-card-foot button:hover{ text-decoration:underline }
.vm-card-foot svg{width:14px;height:14px}
.vm-back.button{margin:0 0 8px;padding-left:0;color:var(--muted-foreground)}.vm-back svg{width:14px;height:14px}
.vm-name strong{max-width:30ch;overflow:hidden;text-overflow:ellipsis}.vm-help{align-self:flex-start}
.vm-foot{flex-wrap:wrap}
</style>
