<script setup lang="ts">
import {computed,defineAsyncComponent,nextTick,onActivated,onDeactivated,onBeforeUnmount,ref,watch} from 'vue'
import {ArrowLeft,UsersRound,ChevronLeft,ChevronRight,Copy,FileSignature,Fingerprint,FolderOpen,LogOut,Monitor,RefreshCw,Server,ShieldCheck,Terminal,X} from '@lucide/vue'
import {teamActions,teamCommands,connectionChoices,connectionKey,type TeamHost,type TeamProfile,type TeamAction,type TeamGrant,type TeamFileAction,type TeamLoginPolicy,type TeamCredentials,type TeamSnapshot} from '../../../shared/team'
import {notify} from '../tips'
import {securityState} from '../security'
import {pageItems,reportTeamError,teamTime as time,type TeamTerminalTab} from '../teamView'
import TeamTerminal from './TeamTerminal.vue'
import TeamLocalLogin from './TeamLocalLogin.vue'
import type {TakeLocalInput} from '../../../shared/team'
import TeamAuthorization from './TeamAuthorization.vue'
import TeamProfiles from './TeamProfiles.vue'
import ConsoleSearch from './VmrackSearch.vue'
import TeamSigning from './TeamSigning.vue'
import TeamFiles from './TeamFiles.vue'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

defineProps<{terminalId?:string}>()
const emit=defineEmits<{terminals:[tabs:TeamTerminalTab[]];activate:[id:string];hosts:[];output:[id:string]}>()
const api=window.termdesk!.team!
const TeamDesktop=defineAsyncComponent(()=>import('./TeamDesktop.vue'))
const server=ref(''),snapshot=ref<TeamSnapshot>(),center=ref<'hosts'|'sign'|'plans'>('hosts')
const policy=ref<TeamLoginPolicy>(),user=ref(''),password=ref(''),method=ref<TeamCredentials['method']>()
const loginForm=ref<HTMLFormElement>()
const profiles=ref<TeamProfile[]>([]),loaded=ref(false),adding=ref(false)
const hasSession=ref(false)
const selectedProfile=ref<TeamProfile>()
let listRequest=0
function showProfiles(items:TeamProfile[]){
  listRequest++
  profiles.value=items
  loaded.value=true
}
async function loadProfiles(){
  const version=++listRequest
  try{
    const result=await api.profiles()
    if(version===listRequest&&!securityState.locked){
      hasSession.value=result.hasSession
      showProfiles(result.items)
    }
  }catch(error){
    if(version===listRequest){loaded.value=true;reportTeamError(error)}
  }
}
onActivated(()=>{if(!snapshot.value&&!policy.value)void loadProfiles()})
function startAdding(){
  adding.value=true
  server.value=user.value=password.value=''
  selectedProfile.value=undefined
}
function home(){
  selectedProfile.value=undefined
  adding.value=false
  server.value=user.value=password.value=''
  void loadProfiles()
}
async function enterProfile(profile:TeamProfile,manual:boolean){
  if(busy.value)return
  selectedProfile.value=profile
  user.value=profile.user
  password.value=''
  await perform(()=>update(undefined,manual))
  if(!snapshot.value&&!policy.value)home()
}
function focusLogin(event:Event){
  const field=loginForm.value?.querySelector<HTMLInputElement>('input:not([readonly]):enabled')
  if(field){event.preventDefault();field.focus()}
}
function closeLogin(){
  if(busy.value)return
  if(!policy.value){home();return}
  // The logout event returns to the list instead of reopening the address step.
  adding.value=false
  void back()
}
onDeactivated(()=>{password.value=''})
const working=ref(false),signing=ref(false),busy=computed(()=>working.value||signing.value)
const grantID=ref(''),active=ref('')
const search=ref(''),accountID=ref(''),choice=ref(''),now=ref(Date.now())
const clock=setInterval(()=>{if(snapshot.value)now.value=Date.now()},1000)
const localLogin=ref<InstanceType<typeof TeamLocalLogin>>()
type Tab={connected?:boolean;takeLocal?:TakeLocalInput;id:string;label:string;grant:TeamGrant}
const tabs=ref<Tab[]>([])
const terminalViews=new Map<string,InstanceType<typeof TeamTerminal>>()
function setTerminal(id:string,view:unknown){
  if(view)terminalViews.set(id,view as InstanceType<typeof TeamTerminal>)
  else terminalViews.delete(id)
}
const isTerminal=(tab:Tab)=>tab.grant.action==='ssh.connect'||tab.grant.action==='ssh.exec'
const terminalTabs=computed(()=>tabs.value.filter(isTerminal))
const inlineTabs=computed(()=>tabs.value.filter(t=>!isTerminal(t)))
watch(()=>terminalTabs.value.map((t):TeamTerminalTab=>({
  team:true,id:t.id,name:t.grant.username+'@'+t.grant.name,label:t.label,connected:!!t.connected,
  close:()=>close(t.id),focus:()=>terminalViews.get(t.id)?.focus()
})),items=>emit('terminals',items),{flush:'sync'})
function showTab(tab:Tab){
  grantID.value=''
  if(isTerminal(tab)){
    active.value=''
    emit('activate',tab.id)
  }else active.value=tab.id
}
const isFile=(action:TeamAction):action is TeamFileAction=>action.startsWith('sftp.')
const icon=(action:TeamAction)=>isFile(action)?FolderOpen:action==='rdp.connect'?Monitor:Terminal
const caption=(g:TeamGrant)=>teamActions[g.action]+(g.command_id?' · '+teamCommands[g.command_id]:'')
const host=computed(()=>snapshot.value?.grants.find(g=>g.grant_id===grantID.value))
const accounts=computed(()=>host.value?.accounts.map(a=>({value:a.account_id,label:a.username+' · '+a.protocol.toUpperCase()}))||[])
const choices=computed(()=>host.value?connectionChoices(host.value,accountID.value):[])
const grant=computed(()=>choices.value.find(g=>connectionKey(g)===choice.value))
const modes=[
  {value:'ssh.connect',label:'SSH 终端'},
  {value:'sftp',label:'SFTP'},
  {value:'ssh.exec',label:'指定命令'},
  {value:'rdp.connect',label:'RDP 远程桌面'}
]
const modeFor=(g:TeamGrant)=>isFile(g.action)?'sftp':g.action
const modeOptions=computed(()=>modes.filter(m=>choices.value.some(g=>modeFor(g)===m.value)))
const mode=computed(()=>grant.value&&modeFor(grant.value))
const operations=computed(()=>choices.value.filter(g=>modeFor(g)===mode.value).map(g=>({
  value:connectionKey(g),label:g.command_id?teamCommands[g.command_id]:teamActions[g.action].replace(/^SFTP /,'')
})))
function pickMode(id:string){
  const first=choices.value.find(g=>modeFor(g)===id)
  if(first&&mode.value!==id)choice.value=connectionKey(first)
}
const destination=computed(()=>{
  const local=grant.value?.local
  if(!local)return ''
  const address=local.address.includes(':')?'['+local.address+']':local.address
  return address+':'+local.port
})
watch(accounts,list=>{
  if(!list.some(a=>a.value===accountID.value))accountID.value=list[0]?.value||''
},{flush:'sync'})
watch(choices,list=>{
  if(!list.some(g=>connectionKey(g)===choice.value))choice.value=list[0]?connectionKey(list[0]):''
},{flush:'sync'})
const roles:Record<string,string>={system:'系统管理员',admin:'管理员',member:'普通成员'}
const gatewayStates:Record<string,string>={online:'在线',offline:'离线',disabled:'已停用',revoked:'证书已吊销',unknown:'状态待核实'}
const identity=computed(()=>snapshot.value?.me)
const grants=computed(()=>{
  const q=search.value.trim().toLowerCase()
  return (snapshot.value?.grants||[]).filter(g=>Date.parse(g.expires_at)>now.value&&
    (!q||[g.name,g.asset_id,...g.accounts.map(a=>a.username)].some(v=>v.toLowerCase().includes(q))))
})
const {items:groupList,page,pages}=pageItems(grants,6)
watch(search,()=>{page.value=1})
watch([host,now],([target,at])=>{
  if(grantID.value&&(!target||Date.parse(target.expires_at)<=at))grantID.value=''
})
const accountNames=(g:TeamHost)=>g.accounts.map(a=>a.username).join('、')||'暂无账号'
const roleName=computed(()=>roles[identity.value?.role||''])
const gatewayState=(v:string)=>gatewayStates[v]||'待核实'
async function copyDevice(){
  const me=identity.value
  if(!me||securityState.locked)return
  try{
    await navigator.clipboard.writeText(me.device_id)
    if(identity.value===me&&!securityState.locked)notify('已复制本次登录的设备 ID')
  }catch{
    if(identity.value===me&&!securityState.locked)notify('无法复制设备 ID，请检查剪贴板权限','error')
  }
}
async function switchWorkspace(){
  if(!await api.logout())notify('本机已退出，服务端退出与模式关闭状态待核实','error')
}
async function logout(){
  if(!await api.logout())notify('本机已退出，服务端退出与模式关闭状态待核实','error')
  else notify('已退出团队')
}

function reset(){
  tabs.value=[];active.value='';search.value='';center.value='hosts'
  page.value=1
  grantID.value=''
}
let epoch=0
const stop=api.onEvent(event=>{
  if(event.type==='logout'){
    epoch++
    hasSession.value=false
    if(snapshot.value||selectedProfile.value||!adding.value)home()
    reset()
    snapshot.value=policy.value=undefined
    user.value=password.value=''
  }
  if(event.type==='key-removed'&&!securityState.locked){
    if(event.confirmed)notify('签署钥匙已移除，已提交关闭模式请求。请核对主机回执。','info')
    else notify('钥匙已移除，无法确认模式关闭。请立即核对主机并联系管理员。','error')
  }
})
onBeforeUnmount(()=>{emit('terminals',[]);stop();clearInterval(clock);epoch++;listRequest++})
async function perform(action:()=>Promise<void>){
  if(busy.value)return
  working.value=true
  try{await action()}
  catch(error){reportTeamError(error)}
  finally{working.value=false}
}
async function submit(selected?:TeamCredentials['method']){
  if(busy.value)return
  const current=policy.value
  if(!current){
    await perform(()=>update())
    await nextTick()
    loginForm.value?.querySelector('input')?.focus()
    return
  }
  if(current.binding&&selected!=='enroll')return
  const choice=selected??(current.mode==='hardware'?'hardware':'password')
  method.value=choice
  const credentials:TeamCredentials=choice==='password'?{method:choice,user:user.value,password:password.value}:{method:choice}
  password.value=''
  await perform(()=>update(credentials))
  method.value=undefined
}
async function back(){
  password.value=''
  const binding=policy.value?.binding
  try{
    if(!await api.logout()&&binding)notify('本机已取消，服务端绑定许可清理状态待核实','error')
  }catch(error){reportTeamError(error)}
}
async function update(input?:TeamCredentials,manual=false){
  const attempt=epoch
  const next=snapshot.value?await api.refresh():
    input&&policy.value?await api.authenticate(policy.value.id,input):
    selectedProfile.value?await api.enterProfile(selectedProfile.value.id,manual):
    await api.login(server.value.trim())
  if(epoch!==attempt||securityState.locked)return
  if('mode' in next){
    if(policy.value?.binding&&!next.binding)notify('已绑定 9A，请使用 PIV 证书登录')
    if(next.saveFailed)notify('已绑定钥匙，但未能清除本机旧密码，请移除该记录','error')
    policy.value=next
    return
  }
  if(!snapshot.value){
    reset()
    user.value=password.value=''
    policy.value=undefined
    adding.value=false
    selectedProfile.value=undefined
    server.value=''
    if(next.saveFailed)notify('已登录，但本机工作区记录未能更新','error')
    else notify(next.resumed?'已重新打开工作区':'已登录团队工作区')
    void loadProfiles()
  }
  for(const tab of tabs.value){
    const available=next.grants.find(g=>g.grant_id===tab.grant.grant_id)
    const nextGrant=available&&connectionChoices(available,tab.grant.account_id).find(g=>connectionKey(g)===connectionKey(tab.grant))
    // The first ticket can pin an unpinned host without changing the grant.
    if(nextGrant?.local?.host_key&&tab.grant.local&&!tab.grant.local.host_key){
      tab.grant.local={...tab.grant.local,host_key:nextGrant.local.host_key}
    }
    if(!nextGrant||!sameGrant(nextGrant,tab.grant))close(tab.id)
  }
  snapshot.value=next
  now.value=Date.now()
}
async function open(){
  const selected=grant.value
  if(!selected||!snapshot.value)return
  // Refresh the main process and the form together. Never use a replacement
  // selection made by a watcher when the requested account disappeared.
  const attempt=epoch
  await update()
  await nextTick()
  if(attempt!==epoch||securityState.locked||!snapshot.value)return
  const current=grant.value
  if(!current||connectionKey(current)!==connectionKey(selected)||current.asset_id!==selected.asset_id||
     current.username!==selected.username||!!current.local!==!!selected.local){
    notify('授权或登录账号已变化，请重新选择','error')
    return
  }
  if(current.gateway_status!=='online'){notify('连接服务暂不可用，请稍后重试','error');return}
  if(selected.local&&current.local&&(selected.local.address!==current.local.address||selected.local.port!==current.local.port||
     selected.local.host_key&&selected.local.host_key!==current.local.host_key)){
    notify('目标主机已更新，请核对新地址后再次点击连接','info')
    return
  }
  const existing=tabs.value.find(t=>sameGrant(t.grant,current))
  if(existing){showTab(existing);return}
  if(tabs.value.length>=8){notify('请先关闭不需要的团队会话','info');return}
  let input=current.local?localLogin.value?.take():undefined
  if(current.local&&!input){notify('请选择本机凭据或输入本次登录凭据','error');return}
  const takeLocal=()=>{const once=input;input=undefined;return once}
  const id=crypto.randomUUID()
  const tab:Tab={id,takeLocal:current.local?takeLocal:undefined,
    grant:{...current},label:current.username+'@'+current.name+' · '+caption(current)}
  tabs.value.push(tab)
  showTab(tab)
}
function close(id:string){
  tabs.value=tabs.value.filter(t=>t.id!==id)
  if(active.value===id)active.value=''
}
function sameGrant(a:TeamGrant,b:TeamGrant){
  return a.grant_id===b.grant_id&&a.action===b.action&&a.gateway_id===b.gateway_id&&
    a.asset_id===b.asset_id&&a.account_id===b.account_id&&a.command_id===b.command_id&&a.username===b.username&&
    a.local?.address===b.local?.address&&a.local?.port===b.local?.port&&a.local?.host_key===b.local?.host_key
}
async function renew(tab:Tab){
  if(!snapshot.value)return
  await update()
  const current=snapshot.value
  if(!current||securityState.locked)return
  const index=current.grants.findIndex(g=>g.grant_id===tab.grant.grant_id&&Date.parse(g.expires_at)>Date.now())
  if(index<0){notify('本次授权已过期或撤销，请联系管理员','error');return}
  emit('hosts')
  close(tab.id)
  active.value=search.value=''
  center.value='hosts'
  await nextTick()
  if(current!==snapshot.value)return
  page.value=Math.floor(index/6)+1
  grantID.value=current.grants[index].grant_id
  accountID.value=tab.grant.account_id
  choice.value=connectionKey(tab.grant)
}
</script>
<template>
  <section class="team-page" aria-label="团队工作区">
    <template v-if="!snapshot&&loaded">
      <TeamProfiles :items="profiles" :busy="busy" :has-session="hasSession"
        @refresh="loadProfiles" @change="showProfiles" @enter="enterProfile" @add="startAdding" @logout="perform(logout)"/>
      <Dialog :open="adding||!!policy" :busy="busy" :title="adding?'添加工作区':selectedProfile?.note||'登录团队工作区'"
        :description="policy?.site || '请填写完整的 HTTPS 地址，保留端口和专属入口路径。'"
        @open-auto-focus="focusLogin" @update:open="!$event&&closeLogin()">
        <form id="team-login" ref="loginForm" class="host-form" @submit.prevent="submit()">
          <label v-if="!policy">OpsDesk Server<Input label="OpsDesk Server" v-model="server" type="url" required :disabled="busy" placeholder="https://ops.example.com/专属入口/"/></label>
          <p v-else-if="policy?.binding">账号「{{policy.binding}}」需要绑定 YubiKey。绑定 9A 登录证书后，原密码将停用。</p>
          <p v-else-if="policy?.mode==='hardware'">插入已登记的 YubiKey，按系统提示选择通行密钥并触摸。</p>
          <template v-else>
            <label>登录账号<Input label="登录账号" v-model="user" :readonly="!!selectedProfile" autocomplete="username" required :disabled="busy" placeholder="输入登录账号"/></label>
            <label>密码<Input label="密码" v-model="password" type="password" autocomplete="off" required :disabled="busy" placeholder="输入密码"/></label>
          </template>
        </form>
        <template #footer>
          <template v-if="!policy">
            <Button :disabled="busy" @click="closeLogin">取消</Button>
            <Button variant="primary" type="submit" form="team-login" :disabled="busy||!server.trim()">{{busy?'正在登录…':'继续登录'}}</Button>
          </template>
          <template v-else>
            <Button @click="back">{{busy?'取消登录':selectedProfile?'返回工作区列表':'更换服务器'}}</Button>
            <Button v-if="policy.binding" variant="primary" :disabled="busy" @click="submit('enroll')"><Fingerprint/>{{busy?'正在绑定…':'绑定 9A 并停用密码'}}</Button>
            <Button v-else-if="policy.mode==='hardware'" type="submit" form="team-login" variant="primary" :disabled="busy"><Fingerprint/>{{busy?'等待钥匙验证…':'使用 YubiKey 登录'}}</Button>
            <template v-else>
              <Button v-if="policy.piv" :disabled="busy" @click="submit('piv')"><Fingerprint/>{{method==='piv'?'等待 9A 证书验证…':'使用 PIV 证书登录'}}</Button>
              <Button type="submit" form="team-login" variant="primary" :disabled="busy||!user.trim()||!password">{{method==='password'?'正在登录…':'登录'}}</Button>
            </template>
          </template>
        </template>
      </Dialog>
    </template>
    <template v-if="identity">
      <div v-show="!terminalId" class="vm-console team-console-layout">
        <header class="console-head">
          <Button variant="ghost" size="sm" aria-label="切换工作区" title="退出当前团队并返回工作区列表" :disabled="busy" @click="perform(switchWorkspace)">
            <ArrowLeft/><span>切换工作区</span>
          </Button>
          <span class="head-divider"/><UsersRound class="brand"/><strong>团队工作区</strong>
          <span class="account" :title="identity.name+' · '+roleName">{{identity.name}} · {{roleName}}</span>
          <span class="account-email" :title="snapshot?.server">{{snapshot?.server}}</span>
          <div class="region">
            <Button variant="ghost" size="sm" aria-label="复制登录设备 ID" title="复制登录设备 ID" :disabled="busy" @click="copyDevice"><Copy/><span>设备 ID</span></Button>
            <Button variant="ghost" size="sm" aria-label="退出团队" title="退出团队" :disabled="busy" @click="perform(logout)"><LogOut/><span>退出团队</span></Button>
          </div>
        </header>
        <div class="console-layout">
          <nav class="console-nav" aria-label="团队页面与会话">
            <div>
              <h2>资产</h2>
              <button title="授权主机" aria-label="授权主机" :aria-current="!active&&center==='hosts'?'page':undefined" :disabled="busy" @click="active='';center='hosts'">
                <Server/><span>授权主机</span>
              </button>
            </div>
            <div v-if="['system','admin'].includes(identity.role)||identity.can_sign">
              <h2>授权管理</h2>
              <button title="签署团队授权" aria-label="签署团队授权" :aria-current="!active&&center==='sign'?'page':undefined" :disabled="busy" @click="active='';center='sign'">
                <FileSignature/><span>签署团队授权</span>
              </button>
              <button title="高级授权中心" aria-label="高级授权中心" :aria-current="!active&&center==='plans'?'page':undefined" :disabled="busy" @click="active='';center='plans'">
                <ShieldCheck/><span>高级授权中心</span>
              </button>
            </div>
            <div v-if="inlineTabs.length">
              <h2>活动会话</h2>
              <div v-for="tab of inlineTabs" :key="tab.id" class="session-tab">
                <button class="session-link" :disabled="busy" :title="tab.label" :aria-label="tab.label" :aria-current="active===tab.id?'page':undefined" @click="active=tab.id">
                  <component :is="icon(tab.grant.action)"/><span>{{tab.grant.username}}@{{tab.grant.name}}<small>{{caption(tab.grant)}}</small></span>
                </button>
                <button class="close-tab" :aria-label="'关闭 '+tab.label" :title="'关闭 '+tab.label" @click="close(tab.id)"><X/></button>
              </div>
            </div>
          </nav>
          <div v-show="!!active" class="team-sessions">
            <template v-for="tab of inlineTabs" :key="tab.id">
              <TeamFiles v-if="isFile(tab.grant.action)" v-show="active===tab.id" :action="tab.grant.action" :grant-id="connectionKey(tab.grant)" :take-local="tab.takeLocal" @renew="perform(()=>renew(tab))"/>
              <TeamDesktop v-else v-show="active===tab.id" :active="!terminalId&&active===tab.id" :grant-id="connectionKey(tab.grant)" :take-local="tab.takeLocal" @renew="perform(()=>renew(tab))"/>
            </template>
          </div>
          <section v-show="!active" class="console-content" :key="center">
            <TeamAuthorization v-if="center==='plans'&&!active" :me="identity" :busy="busy" :now="now" @working="signing=$event"/>
            <TeamSigning v-else-if="center==='sign'&&!active" :busy="busy" @working="signing=$event"/>
            <template v-else-if="center==='hosts'">
              <header class="vps-head">
                <h1>授权主机</h1>
                <div class="vps-actions">
                  <Button size="sm" :disabled="busy" aria-label="刷新团队数据" @click="perform(()=>update())"><RefreshCw/>刷新主机</Button>
                </div>
              </header>
              <section class="vm-list" aria-label="授权主机列表">
                <div class="vm-filter">
                  <ConsoleSearch v-model="search" label="搜索授权主机" placeholder="搜索主机或账号" autocomplete="off"/>
                  <span>{{grants.length}} 台主机</span>
                </div>
                <div class="vm-table">
                  <table>
                    <thead><tr><th>主机名称</th><th>登录账号</th><th>网关状态</th><th>授权到期时间</th><th class="connect-column">操作</th></tr></thead>
                    <tbody>
                      <tr v-for="g in groupList" :key="g.grant_id">
                        <td><span class="asset-name" :title="g.name+' · '+g.asset_id"><Server/><strong>{{g.name}}</strong></span></td>
                        <td><span class="account-names" :title="accountNames(g)">{{accountNames(g)}}</span></td>
                        <td><span class="state"><i :class="{off:g.gateway_status!=='online'}"/>{{gatewayState(g.gateway_status)}}</span></td>
                        <td>{{g.expires_at.startsWith('9999-12-31')?'永久授权':time(g.expires_at)}}</td>
                        <td class="connect-column">
                          <Button size="sm" variant="primary" :disabled="busy" :aria-label="'连接 '+g.name"
                            aria-haspopup="dialog" @click="grantID=g.grant_id"><Terminal/>连接</Button>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p v-if="!groupList.length" class="vm-empty">{{search?'没有匹配的主机':'暂无有效授权'}}</p>
                <div v-if="pages>1" class="host-pages">
                  <Button variant="ghost" size="icon-sm" aria-label="上一页" :disabled="busy||page<=1" @click="page--"><ChevronLeft/></Button>
                  <span>{{page}} / {{pages}}</span>
                  <Button variant="ghost" size="icon-sm" aria-label="下一页" :disabled="busy||page>=pages" @click="page++"><ChevronRight/></Button>
                </div>
              </section>
              <Dialog v-if="host&&!active&&!terminalId" :open="true" appearance="credential" :title-icon="Server"
                :title="'连接 '+host.name" :description="destination||host.asset_id" :busy="busy"
                @update:open="!$event&&(grantID='')">
                <p v-if="!accounts.length">此主机还没有登录账号，请联系管理员添加。</p>
                <form v-else id="team-asset-connect" class="connection-form" @submit.prevent="perform(open)">
                  <div class="team-field">
                    <span>登录账号</span>
                    <Select v-model="accountID" :options="accounts" label="登录账号" :disabled="busy" wide-menu/>
                  </div>
                  <template v-if="grant">
                    <div class="team-field">
                      <span>连接方式</span>
                      <Select :model-value="mode" :options="modeOptions" label="连接方式" :disabled="busy" @update:model-value="pickMode"/>
                    </div>
                    <div v-if="mode==='sftp'||mode==='ssh.exec'" class="team-field">
                      <span>{{mode==='sftp'?'文件操作':'指定命令'}}</span>
                      <Select v-model="choice" :options="operations" :label="mode==='sftp'?'文件操作':'指定命令'" :disabled="busy" wide-menu/>
                    </div>
                    <TeamLocalLogin v-if="grant.local" ref="localLogin" :key="choice" :grant="grant" :disabled="busy"/>
                  </template>
                </form>
                <template #footer>
                  <Button size="sm" :disabled="busy" @click="grantID=''">取消</Button>
                  <Button v-if="grant" size="sm" variant="primary" form="team-asset-connect" type="submit"
                    :disabled="busy||Date.parse(grant.expires_at)<=now">
                    <component :is="icon(grant.action)"/>{{grant.command_id?'执行指定命令':'连接'}}
                  </Button>
                </template>
              </Dialog>
            </template>
          </section>
        </div>
      </div>
      <TeamTerminal v-for="tab of terminalTabs" :key="tab.id" :host="tab.grant.name" :ref="view=>setTerminal(tab.id,view)"
        v-show="terminalId===tab.id" :active="terminalId===tab.id" @online="tab.connected=$event" @output="emit('output',tab.id)"
        :grant-id="connectionKey(tab.grant)" :take-local="tab.takeLocal" :command="tab.grant.command_id" @renew="perform(()=>renew(tab))"/>
    </template>
  </section>
</template>
<style scoped src="./ui/consoleLayout.css"></style>
<style scoped src="./ui/consoleList.css"></style>
<style scoped>
.team-page{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;font-size:13px;container-type:inline-size}
h1,h2,p{margin:0}h1{font-size:20px}h2{font-size:14px}
p,small{color:var(--muted-foreground);line-height:1.65;font-size:13px;overflow-wrap:anywhere}
label{display:grid;gap:9px}
</style>
<style scoped src="./teamWorkspace.css"></style>
