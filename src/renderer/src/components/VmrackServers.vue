<script setup lang="ts">
import {TooltipProvider} from 'reka-ui'
import ActionTip from './ui/ActionTip.vue'
import {computed,onMounted,onDeactivated,onBeforeUnmount,ref,watch} from 'vue'
import {ArrowRight,KeyRound,Copy,Pencil,MapPin,Cloud,RotateCw,Trash2,Search,Plus,Check,ExternalLink} from '@lucide/vue'
import {vmrackDev,vmrackRegionLabel,type VmrackRegion,serverStates as labels,formatVmrackBalance,indexPlatformHosts,type VmrackAccounts,type VmrackAccountSummary,type VmrackServer} from '../../../shared/vmrack'
import type {Host} from '../../../shared/model'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Select from './ui/Select.vue'
import Input from './ui/Input.vue'
import VmrackVpsAddresses from './VmrackVpsAddresses.vue'
import VmrackConsole from './VmrackConsole.vue'
import type {ResourceSection} from '../../../shared/vmrackResources'
import HostSystemIcon from './HostSystemIcon.vue'
import {errorText} from './operations/client'
import {notify} from '../tips'
const props=defineProps<{hosts:Host[];groups:{value:string;label:string}[];commit:(rows:VmrackServer[],group:string,protocol:'ssh'|'rdp')=>Promise<number>;readonly:boolean}>()
const bridge=window.termdesk?.vmrack
const restartHint='VMRack 账号接口已更新，请完全退出并重新启动 TermDesk 后再试。'
const api=typeof bridge?.userInfo==='function'&&typeof bridge?.summary==='function'?bridge:undefined
function vmrackError(error:unknown){
  const message=errorText(error)
  return /No handler registered for ['"]vmrack:(?:user-info|summary|rename|transfer-token)['"]/.test(message)?restartHint:message
}
const updateTimeFormat=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
const saved=ref<VmrackAccounts>({revision:'',accounts:[]})
const consoleId=ref(''),section=ref<ResourceSection>('vps')
const profile=computed(()=>saved.value.accounts.find(account=>account.revision===consoleId.value))
const removalId=ref('')
const removalAccount=computed(()=>saved.value.accounts.find(account=>account.revision===removalId.value))
const accountList=computed(()=>[...saved.value.accounts].sort((a,b)=>
  a.account.localeCompare(b.account,'zh-CN')||a.revision.localeCompare(b.revision)))
const alias=ref(''),removing=ref(false),servers=ref<VmrackServer[]>([])
const access=ref(''),secret=ref(''),query=ref(''),group=ref(''),selection=ref<string[]>([])
const setup=ref(false),busy=ref(false),loaded=ref(false),error=ref('')
let epoch=0,unlisten:(()=>void)|undefined
type CardInfo={info?:VmrackAccountSummary;loading?:boolean;error?:string}
const cardInfo=ref(new Map<string,CardInfo>())
const cards=computed(()=>accountList.value.map(account=>({account,summary:cardInfo.value.get(account.revision)})))
let cardEpoch=0
function clearCards(){cardEpoch++;cardInfo.value.clear()}
async function readCard(id:string,request=cardEpoch,manual=false){
  if(!api||request!==cardEpoch||cardInfo.value.get(id)?.loading)return
  const previous=cardInfo.value.get(id)?.info
  cardInfo.value.set(id,{info:previous,loading:true})
  try{
    const info=await api.summary(saved.value.revision,id)
    if(request===cardEpoch){
      const account=saved.value.accounts.find(a=>a.revision===id)
      if(account)account.summary=info
      cardInfo.value.set(id,{info})
      if(manual&&!consoleId.value)notify('邮箱和余额已刷新')
    }
  }catch(e){
    if(request!==cardEpoch)return
    const message=vmrackError(e)
    cardInfo.value.set(id,{info:previous,error:'账号信息未更新'})
    notify(message,'error')
  }
}
function restoreCards(accounts:VmrackAccounts){
  clearCards()
  for(const account of accounts.accounts)cardInfo.value.set(account.revision,{info:account.summary})
}
// Keep decrypted tokens out of the account list and clear them when the dialog closes.
const tokenAccount=ref(''),tokenValue=ref<string|null>(),infoError=ref('')
let infoEpoch=0
function clearInfo(){infoEpoch++;tokenAccount.value='';tokenValue.value=undefined;infoError.value=''}
async function showToken(id:string){
  if(!api)return
  clearInfo();tokenAccount.value=id
  const n=infoEpoch
  if(typeof api.transferToken!=='function'){notify(restartHint,'error');infoError.value='未读取到本地记录';return}
  try{const token=await api.transferToken(saved.value.revision,id);if(n===infoEpoch)tokenValue.value=token}
  catch(e){if(n===infoEpoch){notify(vmrackError(e),'error');infoError.value='未读取到本地记录'}}
}
async function copyToken(){
  const token=tokenValue.value
  if(!token)return
  try{await navigator.clipboard.writeText(token);notify('资源转移 Token 已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
const editId=ref(''),editAlias=ref('')
const editing=computed(()=>saved.value.accounts.find(account=>account.revision===editId.value))
function editAccount(id:string){
  const account=saved.value.accounts.find(row=>row.revision===id)
  if(!account)return
  editAlias.value=account.alias;editId.value=id
}
async function saveAlias(){
  if(!editing.value||busy.value)return
  if(typeof api?.rename!=='function'){notify(restartHint,'error');return}
  const request=++epoch
  busy.value=true
  try{
    const result=await api.rename(saved.value.revision,editId.value,editAlias.value.trim())
    if(request!==epoch)return
    saved.value=result;restoreCards(result);editId.value=''
    notify('账号备注已保存','success')
  }catch(e){if(request===epoch)notify(vmrackError(e),'error')}
  finally{if(request===epoch)busy.value=false}
}
const protocol=ref<'ssh'|'rdp'>('ssh')
function updateServer(server:VmrackServer){
  const current=servers.value.find(s=>s.id===server.id)
  if(!current)return
  if(current.address!==server.address)selection.value=selection.value.filter(id=>id!==server.id)
  Object.assign(current,server)
}
const groupsById=computed(()=>new Map(props.groups.map(g=>[g.value,g.label])))
const rows=computed(()=>{
  const index=indexPlatformHosts(props.hosts)
  return servers.value.map(server=>{
    const host=index.find(server,protocol.value)
    return {server,added:host?(groupsById.value.get(host.group)??'未分组'):'',selectable:!host&&!!server.address}
  })
})
const visible=computed(()=>{
  const q=query.value.trim().toLowerCase()
  return rows.value.filter(({server})=>!q||server.name.toLowerCase().includes(q)||server.address.toLowerCase().includes(q)||
    server.additionalAddresses?.some(ip=>ip.toLowerCase().includes(q)))
})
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
const region=ref<VmrackRegion>('la')
const regions=[{value:'la',label:'洛杉矶（la）'}]
if(vmrackDev)regions.push({value:'la-test',label:'测试环境（la）'})
const environmentNotice=vmrackDev?'测试环境使用 HTTP，请仅使用测试账号和测试密钥。':''
function changeRegion(value:string){
  if(region.value===value||busy.value||!vmrackDev||(value!=='la'&&value!=='la-test'))return
  region.value=value
  access.value='';secret.value=''
}
function openSetup(){region.value='la';alias.value='';access.value='';secret.value='';setup.value=true}
watch(setup,open=>{if(!open){secret.value='';access.value=''}})
watch(groupsById,groups=>{if(!groups.has(group.value))group.value=''})
async function connect(){
  if(!api||busy.value)return
  const request=++epoch
  busy.value=true
  try{
    const {revision,accounts}=await api.userInfo(saved.value.revision,{region:region.value,alias:alias.value.trim(),accessKey:access.value.trim(),secretKey:secret.value})
    if(request!==epoch)return
    saved.value={revision,accounts}
    restoreCards(saved.value)
    setup.value=false
    notify('VMRack 账号已保存','success')
  }catch(e){if(request===epoch)notify(vmrackError(e),'error')}
  finally{if(request===epoch)busy.value=false}
}
async function load(){
  if(!api||busy.value)return
  const request=++epoch
  busy.value=true;error.value=''
  try{
    const list=await api.list(saved.value.revision,consoleId.value)
    if(request!==epoch)return
    const previous=new Map(picked.value.map(server=>[server.id,server.address]))
    servers.value=list
    selection.value=rows.value.filter(({server,selectable})=>selectable&&previous.get(server.id)===server.address).map(({server})=>server.id)
    loaded.value=true
  }catch(e){
    if(request!==epoch)return
    notify(errorText(e),'error')
    error.value=loaded.value?'刷新失败，当前显示上次读取的列表。':'未能读取服务器列表，请刷新重试。'
  }finally{if(request===epoch)busy.value=false}
}
async function sync(){
  const request=++epoch
  clearCards();clearInfo();editId.value='';setup.value=false;removing.value=false;servers.value=[];query.value='';selection.value=[];loaded.value=false;error.value=''
  if(!api){error.value=window.termdesk?restartHint:'请在 TermDesk 桌面版连接 VMRack';return}
  busy.value=true
  try{
    const value=await api.connection()
    if(request!==epoch)return
    saved.value=value;restoreCards(value);busy.value=false
    if(profile.value){if(section.value==='vps')await load()}
    else consoleId.value=''
  }catch(e){if(request===epoch){notify(errorText(e),'error');error.value='无法读取账号列表';busy.value=false}}
}
function selectAccount(id:string){
  if(!api||busy.value)return
  clearInfo();section.value='vps';consoleId.value=id
  void readCard(id)
  void load()
}
function showAccounts(){
  if(!consoleId.value)return
  epoch++;consoleId.value='';busy.value=false;loaded.value=false;error.value=''
  servers.value=[];query.value='';selection.value=[]
}
function changeSection(next:ResourceSection){
  section.value=next
  if(next==='vps'&&!loaded.value&&!busy.value)void load()
}
function confirmRemoval(id:string){
  removalId.value=id;removing.value=true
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
  if(!picked.value.length||props.readonly||busy.value||error.value)return
  const request=++epoch
  busy.value=true
  try{const n=await props.commit(picked.value,group.value,protocol.value);if(request!==epoch)return;selection.value=[];notify(n?'已加入 '+n+' 台主机':'所选服务器已在主机库中','success')}
  catch(e){if(request===epoch)notify(errorText(e),'error')}
  finally{if(request===epoch)busy.value=false}
}
onMounted(()=>{unlisten=api?.onChange(sync);void sync()})
onDeactivated(()=>{clearInfo();setup.value=false})
onBeforeUnmount(()=>{epoch++;clearCards();clearInfo();unlisten?.();secret.value=''})
</script>
<template>
<TooltipProvider :delay-duration="150" disable-hoverable-content ignore-non-keyboard-focus>
<section class="vm-page" :class="{'vm-account-page':!profile}">
<header v-if="!profile" class="library-toolbar library-actions">
  <Button :disabled="busy||!api" @click="openSetup"><Plus aria-hidden="true"/>添加账号</Button>
</header>
<p v-if="error&&!profile" class="op-error" role="alert">{{error}}</p>
<section v-if="!profile" class="vm-accounts" aria-labelledby="vm-accounts-title">
  <h1 id="vm-accounts-title">已保存账号（{{accountList.length}}）</h1>
  <ul v-if="accountList.length" class="vm-account-list">
    <li v-for="{account,summary} in cards" :key="account.revision" class="vm-account-card">
      <div class="vm-card-head">
        <span class="vm-cloud"><Cloud aria-hidden="true"/></span>
        <div class="vm-card-tools">
          <Button size="sm" variant="ghost" :disabled="busy" @click="editAccount(account.revision)"><Pencil aria-hidden="true"/>编辑备注</Button>
          <ActionTip label="刷新邮箱和余额"><Button size="icon-sm" variant="ghost" :disabled="busy||summary?.loading" :aria-label="'刷新 '+account.account+' 的邮箱和余额'" @click="readCard(account.revision,cardEpoch,true)"><RotateCw/></Button></ActionTip>
        </div>
      </div>
      <h2 :title="account.alias||'VMRack 账号'">{{account.alias||'VMRack 账号'}}</h2>
      <code>{{account.maskedAccessKey}}</code>
      <dl v-if="summary?.info" class="vm-card-info">
        <dt>账号邮箱</dt><dd>{{summary.info.email||'未提供'}}</dd>
        <dt>可用余额</dt><dd title="上次保存的余额，点击卡片刷新按钮可更新">{{formatVmrackBalance(summary.info.balanceCents)}}</dd>
        <dt>上次更新时间</dt><dd><time v-if="summary.info.updatedAt" :datetime="summary.info.updatedAt">{{updateTimeFormat.format(new Date(summary.info.updatedAt))}}</time><span v-else>暂无记录</span></dd>
      </dl>
      <div v-if="summary?.error" class="vm-card-status">
        <span class="op-error">{{summary.error}}</span>
        <Button size="sm" variant="ghost" :aria-label="'重新读取 '+account.account+' 的账号信息'" @click="readCard(account.revision,cardEpoch,true)">重试</Button>
      </div>
      <p v-else-if="!summary?.info" class="vm-card-status" role="status">{{summary?.loading?'正在读取邮箱和余额…':'暂无已保存的邮箱和余额，点击刷新获取。'}}</p>
      <div class="vm-card-actions">
        <Button size="sm" variant="ghost" :disabled="busy" @click="showToken(account.revision)"><KeyRound aria-hidden="true"/>查看资源转移 Token</Button>
        <Button size="sm" variant="ghost" class="vm-remove" :disabled="busy" @click="confirmRemoval(account.revision)"><Trash2 aria-hidden="true"/>移除账号</Button>
      </div>
      <div class="vm-card-foot">
        <span><MapPin aria-hidden="true"/>{{vmrackRegionLabel(account.region)}}</span>
        <button type="button" :disabled="busy" :aria-label="'进入 '+account.account+' 的控制台'" @click="selectAccount(account.revision)">进入控制台<ArrowRight aria-hidden="true"/></button>
      </div>
    </li>
  </ul>
  <div v-else-if="busy" class="vm-empty" role="status">正在读取已保存账号…</div>
  <div v-else-if="!error" class="feature-empty"><div class="feature-icon"><Cloud/></div><h2>暂无已保存账号</h2></div>
</section>
<VmrackConsole v-else-if="api&&profile" :servers="servers" :account="profile" :revision="saved.revision" :api="api" :section="section" @update:section="changeSection" @back="showAccounts" @updated="updateServer">
<template #refresh><Button size="sm" :disabled="busy" @click="load"><RotateCw/>刷新服务器</Button></template>
<template #default="{openDetails}">
<p v-if="error" class="op-error" role="alert">{{error}}</p>
<div v-if="busy&&!loaded" class="feature-empty" role="status">正在读取服务器…</div>
<div v-else-if="loaded" class="vm-list">
<div class="vm-filter"><label class="vm-search"><Search/><input v-model="query" aria-label="搜索服务器名称或公网 IP" placeholder="搜索服务器名称或公网 IP" autocorrect="off" autocapitalize="off" spellcheck="false"/></label><span>{{visible.length}} 台服务器</span></div>
<div class="vm-table"><table><thead><tr><th class="tick"><input type="checkbox" aria-label="选择当前筛选结果" :indeterminate="some&&!all" :checked="all" :disabled="busy||!candidates.length" @change="toggleAll"/></th><th>服务器名称</th><th>公网 IP</th><th>镜像 ID</th><th>状态</th><th>本地主机库</th></tr></thead><tbody>
<tr v-for="{server,added,selectable} in visible" :key="server.id" :class="{chosen:selectable&&chosen.has(server.id)}"><td class="tick"><input v-model="selection" type="checkbox" :aria-label="'选择 '+server.name" :value="server.id" :disabled="!selectable||busy" :title="added?'已加入主机库':!server.address?'没有可连接的公网 IP':''"/></td>
<td><button type="button" class="vm-name" :aria-label="'查看服务器详情 '+server.name" :disabled="busy" @click="openDetails(server)"><HostSystemIcon/><strong :title="server.name">{{server.name}}</strong></button></td><td class="ip"><VmrackVpsAddresses :server="server" :query="query"/></td><td>{{server.imageId||'—'}}</td><td><span class="state"><i :class="{off:server.status!==1}"/>{{labels[server.status]??'状态未知'}}</span></td><td><span v-if="added" class="added"><Check/>{{added}}</span><span v-else class="subtle">未添加</span></td>
</tr></tbody></table></div>
<p v-if="!visible.length" class="vm-empty">{{query?'没有匹配的服务器':'此账户在当前地域没有服务器'}}</p>
<footer class="vm-foot"><span>已选 <b>{{picked.length}}</b> 台服务器</span><div><label>连接方式</label><Select :model-value="protocol" label="导入连接方式" :options="[{value:'ssh',label:'SSH'},{value:'rdp',label:'RDP'}]" :disabled="busy" @update:model-value="protocol=$event==='rdp'?'rdp':'ssh'"/><label>目标分组</label><Select v-model="group" label="目标分组" :disabled="busy" :options="groups"/><Button variant="primary" size="sm" :disabled="busy||readonly||!!error||!picked.length" @click="add"><Plus/>加入主机库</Button></div></footer>
</div></template></VmrackConsole></section>
<Dialog :open="!!tokenAccount" title="资源转移 Token" description="他人向此账号转移资源时使用。关闭后将从当前页面清除。" @update:open="!$event&&clearInfo()">
<p v-if="infoError" class="op-error" role="alert">{{infoError}}</p><code v-else-if="tokenValue" class="vm-token">{{tokenValue}}</code><p v-else-if="tokenValue===null">本地尚未保存 Token，请关闭弹窗并刷新此账号。</p><p v-else-if="tokenValue===''">上次获取账号信息时，VMRack 未提供 Token。</p><p v-else role="status">正在读取本地记录…</p>
<template #footer><Button :disabled="!tokenValue" @click="copyToken"><Copy aria-hidden="true"/>复制 Token</Button></template>
</Dialog>
<Dialog :open="!!editing" :busy="busy" title="编辑账号备注" @update:open="!$event&&(editId='')">
<form v-if="editing" id="vmrack-edit-alias" class="host-form vm-form" @submit.prevent="saveAlias">
  <label>账号备注（可选）<Input v-model="editAlias" label="账号备注" placeholder="例如：生产环境" maxlength="64" :disabled="busy"/></label>
  <label>Access Key ID（只读）<Input :model-value="editing.maskedAccessKey" label="Access Key ID" readonly/></label>
</form>
<template #footer><Button :disabled="busy" @click="editId=''">取消</Button><Button variant="primary" type="submit" form="vmrack-edit-alias" :disabled="busy||editAlias.trim()===editing?.alias">保存备注</Button></template>
</Dialog>
<Dialog v-model:open="setup" :busy="busy" title="添加 VMRack 账号" description="读取账号信息成功后，账号密钥将加密保存在工作区数据库中。">
<form id="vmrack-connection" class="host-form vm-form" @submit.prevent="connect"><label>账号备注（可选）<Input v-model="alias" label="账号备注" placeholder="例如：生产环境" maxlength="64" :disabled="busy"/></label>
<label>地域<Select :model-value="region" label="地域" :disabled="busy" :options="regions" @update:model-value="changeRegion"/></label>
<small v-if="vmrackDev&&region!=='la'" class="op-error">{{environmentNotice}}</small>
<label>Access Key ID<Input v-model="access" label="Access Key ID" placeholder="输入 Access Key ID" autocomplete="off" maxlength="128" :disabled="busy" required/></label>
<label>Secret Key<Input v-model="secret" label="Secret Key" placeholder="输入 Secret Key" type="password" autocomplete="new-password" maxlength="512" :disabled="busy" required/></label>
<button class="vm-help" type="button" @click="api?.developer(region)"><ExternalLink/>VMRack 开发者中心</button>
</form>
<template #footer><Button :disabled="busy" @click="setup=false">取消</Button><Button variant="primary" type="submit" form="vmrack-connection" :disabled="!access.trim()||!secret||busy">{{busy?'正在读取…':'连接并保存'}}</Button></template>
</Dialog>
<Dialog v-model:open="removing" :busy="busy" title="移除 VMRack 账号" :description="'从当前工作区移除 '+(removalAccount?.account??'')+' 的已保存密钥？'">

<template #footer><Button :disabled="busy" @click="removing=false">取消</Button><Button variant="destructive" :disabled="busy" @click="disconnect">移除账号</Button></template>
</Dialog>
</TooltipProvider>
</template>

<style scoped>
.vm-page{padding:26px 28px;overflow:auto;height:100%;color:var(--foreground);font-size:13px}
.vm-actions,.vm-foot>div,.vm-name,.state,.added,.vm-help{display:flex;align-items:center;gap:8px}
.vm-actions .button,.vm-foot .button{height:32px;padding:0 12px;font-size:12px}.vm-actions svg,.vm-foot svg{width:14px;height:14px}
.vm-page:not(.vm-account-page){padding:0;overflow:hidden}.vm-token{user-select:text;overflow-wrap:anywhere}
.vm-card-tools{display:flex;align-items:center;gap:3px}.vm-card-tools svg{width:15px;height:15px}
.vm-list{border:1px solid var(--toolbar-divider);border-radius:12px;overflow:hidden;background:var(--card)}
.vm-filter{display:flex;align-items:center;justify-content:space-between;padding:14px 17px;color:var(--muted-foreground);font-size:12px}
.vm-search{display:flex;align-items:center;gap:9px;padding:0 10px;height:32px;width:275px;border-radius:7px;background:var(--control-background)}
.vm-search svg{width:15px;height:15px}.vm-search input{width:100%;background:transparent;color:var(--foreground);font:inherit;border:0;outline:0}
.vm-list table{width:100%;border-collapse:collapse;table-layout:auto}.vm-list thead{background:var(--control-background)}
.vm-list td,.vm-list th{text-align:left;padding:0 14px;font-size:13px;font-weight:400;height:56px;border-top:1px solid var(--toolbar-divider);white-space:nowrap}
.vm-list th{height:35px;color:var(--muted-foreground);font-size:12px}
.vm-list .tick{width:42px;padding-left:16px;padding-right:4px}
.vm-list tr.chosen{background:color-mix(in srgb,var(--primary) 9%,var(--card))}
.vm-name{gap:10px;color:var(--primary);max-width:100%;border-radius:4px}.vm-name:hover strong{text-decoration:underline}.vm-name:focus-visible{outline:2px solid var(--primary)}.vm-name strong{font-weight:550}.vm-name :deep(.system-icon){width:30px;height:30px;border-radius:8px}.vm-name :deep(img){width:19px;height:19px}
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
.vm-card-info,.vm-card-status{margin:12px 0 0;min-height:40px;font-size:13px;line-height:18px}
.vm-card-info{display:grid;grid-template-columns:auto minmax(0,1fr);align-content:center;gap:4px 12px}
.vm-card-info dt,.vm-card-status{color:var(--muted-foreground)}.vm-card-info dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.vm-card-status{display:flex;align-items:center;justify-content:space-between;gap:8px}.vm-card-status .op-error{color:var(--destructive)}
.vm-card-actions{display:flex;align-items:center;flex-wrap:wrap;gap:4px;margin-top:12px}
.vm-card-actions .button{padding-inline:6px;font-size:12px}.vm-card-actions svg{width:14px;height:14px}
.vm-card-actions .vm-remove{color:var(--destructive)}
.vm-card-foot{border-top:1px solid var(--toolbar-divider);margin-top:8px;padding-top:4px}
.vm-card-foot span,.vm-card-foot button{display:inline-flex;align-items:center;gap:6px;font-size:13px}
.vm-card-foot span{color:var(--muted-foreground)}
.vm-card-foot button{min-height:34px;color:var(--primary);border-radius:5px}
.vm-card-foot button:hover{ text-decoration:underline }
.vm-card-foot svg{width:14px;height:14px}
.vm-back.button{margin:0 0 8px;padding-left:0;color:var(--muted-foreground)}.vm-back svg{width:14px;height:14px}
.vm-name strong{max-width:30ch;overflow:hidden;text-overflow:ellipsis}.vm-help{align-self:flex-start}
.vm-foot{flex-wrap:wrap}
</style>
