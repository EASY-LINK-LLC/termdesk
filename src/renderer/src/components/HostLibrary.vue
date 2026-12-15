<script setup lang="ts">
import type { GroupRow } from '../../../shared/hostGroups'
import { computed, nextTick, onBeforeUnmount, ref, watch, type Component } from 'vue'
import { ChevronRight, Copy, Fingerprint, KeyRound, LockKeyhole, Folder, FolderInput, FolderSync, Pencil, PanelsTopLeft, Plug, Search, Terminal, Trash2 } from '@lucide/vue'
import { isSshHost, type Host } from '../../../shared/model'
import { isPresentedKeyError } from '../../../shared/security'
import { TooltipProvider } from 'reka-ui'
import ActionTip from './ui/ActionTip.vue'
import Dialog from './ui/Dialog.vue'
import CredentialSecretField from './CredentialSecretField.vue'
import { securityState } from '../security'
import { notify } from '../tips'
import HostSystemIcon from './HostSystemIcon.vue'
import Button from './ui/Button.vue'
import DropdownMenu from './ui/DropdownMenu.vue'

const props=withDefaults(defineProps<{
 yubiKeyHosts:ReadonlySet<string>;searching:boolean;hosts:Host[];groups:GroupRow[];trail:Pick<GroupRow, 'id' | 'name'>[];selected:string;layout:'grid'|'list';connectedHostIds:string[];canOpenWindow:boolean;readonly?:boolean
}>(),{readonly:false})
const emit=defineEmits<{
 clearSearch:[];selectGroup:[id:string];select:[id:string];connect:[id:string];newWindow:[id:string];sftp:[id:string];edit:[id:string];move:[id:string,group:string];copy:[id:string,group:string];duplicate:[id:string];copyLink:[id:string];remove:[id:string]
}>()
interface MenuEntry {id:string;label:string;icon?:Component;disabled?:boolean;reason?:string;danger?:boolean;shortcut?:string;separatorBefore?:boolean;children?:MenuEntry[]}
const section=ref<HTMLElement>(),menuHost=ref(''),menuTarget=ref(''),menuGroups=ref<{id:string;path:string}[]>([])
const destinations = computed(() => [{id:'', path:'未分组'}, ...props.groups])
const menuOutside=ref(false),skipMenuFocus=ref(false)
const cards=new Map<string,HTMLElement>()
let focusIndex=0
const loginMethods={
 password:{icon:LockKeyhole,label:'密码登录'},
 key:{icon:KeyRound,label:'SSH 密钥登录'},
 yubikey:{icon:Fingerprint,label:'YubiKey FIDO2 登录'}
}
function loginMethod(host:Host){
 return loginMethods[host.auth==='key'&&props.yubiKeyHosts.has(host.id)?'yubikey':host.auth]
}
function hostTitle(host: Host) { return host.name?.trim() || host.address }
function currentHost(id:string){return props.hosts.find(host=>host.id===id)}
function registerCard(id:string,value:unknown){if(value instanceof HTMLElement)cards.set(id,value);else cards.delete(id)}
function selectHost(id:string){if(currentHost(id))emit('select',id)}
function focusHost(id=props.selected){const target=cards.get(id)||cards.get(props.hosts[Math.min(focusIndex,props.hosts.length-1)]?.id);(target||section.value)?.focus({preventScroll:true});return Boolean(target||section.value)}
function openMenu(id:string,open:boolean){
 if(open&&currentHost(id)){menuHost.value=id;menuTarget.value=id;menuGroups.value=destinations.value;menuOutside.value=false;skipMenuFocus.value=false;focusIndex=Math.max(0,props.hosts.findIndex(host=>host.id===id));emit('select',id)}
 else if(menuHost.value===id)menuHost.value=''
}
function interactOutside(event:Event){if(!event.defaultPrevented)menuOutside.value=true}
function closeMenu(event:Event){
 if(event.defaultPrevented)return
 event.preventDefault()
 if(menuOutside.value||skipMenuFocus.value)return
 void nextTick(()=>focusHost(menuTarget.value))
}
const windowApi = window.termdesk?.vault
const passwordHost = ref(''), rootPassword = ref('')
let passwordRequest = 0
function clearPassword() {
 passwordRequest++
 passwordHost.value = ''
 rootPassword.value = ''
}
async function exportRootPassword(id:string) {
 if (!windowApi?.revealRootPassword || securityState.locked) return
 clearPassword()
 const request = passwordRequest
 passwordHost.value = id
 try {
  const password = await windowApi.revealRootPassword(id)
  if (request === passwordRequest && !securityState.locked && currentHost(id)) rootPassword.value = password
 } catch (error) {
  if (request !== passwordRequest) return
  clearPassword()
  if (!isPresentedKeyError(error)) notify(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /,'') : '读取密码失败','error')
 }
}
async function copyRootPassword() {
 if (securityState.locked || !rootPassword.value) return
 try { await navigator.clipboard.writeText(rootPassword.value); notify('root 密码已复制','success') }
 catch { notify('复制失败，可显示密码后手动复制','error') }
}
watch(() => securityState.locked, locked => { if (locked) clearPassword() }, {flush:'sync'})
watch(() => {
 const host = currentHost(passwordHost.value)
 return host && [host.id, host.protocol, host.address, host.port].join('|')
}, (next, previous) => { if (previous && previous !== next && passwordHost.value) clearPassword() }, {flush:'sync'})
onBeforeUnmount(clearPassword)
function menuItems(host:Host):MenuEntry[]{
 const groups=menuTarget.value===host.id&&menuGroups.value.length?menuGroups.value:destinations.value
 const mutationReason=props.readonly?'配置暂不可修改':undefined
 return[
  {id:'quick-connect',label:'快速连接',icon:Plug,shortcut:'↵'},
  {id:'connect',label:'连接',icon:Plug,children:[
   {id:'connect-tab',label:host.protocol==='rdp'?'新桌面标签':'新终端标签',icon:Terminal},
   {id:'connect-window',label:'新工作区窗口',icon:PanelsTopLeft,disabled:!props.canOpenWindow,reason:'独立窗口仅在桌面版提供'},
   ...(!isSshHost(host)?[]:[{id:'connect-sftp',label:'SFTP 文件管理',icon:FolderSync}]),
  ]},
  {id:'edit',label:'编辑主机',icon:Pencil,shortcut:'E',disabled:props.readonly,reason:mutationReason},
  {id:'move',label:'移动到',icon:FolderInput,disabled:props.readonly,reason:mutationReason,children:groups.map((group,index)=>({id:'move:'+index,label:group.path,icon:Folder,disabled:props.readonly||group.id===host.group,reason:props.readonly?mutationReason:'已在此分组'}))},
  {id:'copy',label:'复制到',icon:Copy,disabled:props.readonly,reason:mutationReason,children:groups.map((group,index)=>({id:'copy:'+index,label:group.path,icon:Folder,disabled:props.readonly,reason:mutationReason}))},
  {id:'duplicate',label:'复制主机配置',icon:Copy,disabled:props.readonly,reason:mutationReason},
  ...(!isSshHost(host) ? [] : [{id:'export-root',label:'导出 root 密码…',icon:KeyRound,disabled:!windowApi?.revealRootPassword}]),
  {id:'copy-link',label:host.protocol==='serial'?'复制串口设备名称':host.protocol==='rdp'?'复制 RDP 地址':'复制 SSH 命令',icon:Terminal},
  {id:'remove',label:'删除主机配置',icon:Trash2,danger:true,disabled:props.readonly,reason:mutationReason},
 ]
}
function action(id:string,value:string){
 const host=currentHost(id);if(!host)return
 const item=menuItems(host).flatMap(entry=>entry.children||[entry]).find(entry=>entry.id===value)
 if(!item||item.disabled)return
 const groupAction=/^(move|copy):(\d+)$/.exec(value)
 if(groupAction){
  const group=menuGroups.value[Number(groupAction[2])]?.id
  if(group===undefined||group!==''&&!props.groups.some(row=>row.id===group)||props.readonly)return
  if(groupAction[1]==='move')emit('move',id,group);else emit('copy',id,group)
  return
 }
 switch(value){
  case'quick-connect':case'connect-tab':skipMenuFocus.value=true;emit('connect',id);break
  case'connect-window':skipMenuFocus.value=true;emit('newWindow',id);break
  case'connect-sftp':skipMenuFocus.value=true;emit('sftp',id);break
  case'edit':skipMenuFocus.value=true;emit('edit',id);break
  case'duplicate':emit('duplicate',id);break
  case'export-root':void exportRootPassword(id);break
  case'copy-link':emit('copyLink',id);break
  case'remove':skipMenuFocus.value=true;emit('remove',id);break
 }
}
function cardKey(event:KeyboardEvent,id:string){
 if(event.target!==event.currentTarget||event.ctrlKey||event.metaKey||event.altKey)return
 if(event.key==='Enter'){event.preventDefault();if(!event.repeat&&currentHost(id)){emit('select',id);emit('connect',id)}}
 else if(event.key.toLowerCase()==='e'&&!props.readonly){event.preventDefault();if(!event.repeat&&currentHost(id)){emit('select',id);emit('edit',id)}}
 else if(event.key===' '){event.preventDefault();selectHost(id)}
}
watch(()=>props.hosts.map(host=>host.id),ids=>{
 for(const id of cards.keys())if(!ids.includes(id))cards.delete(id)
 if(menuTarget.value&&!ids.includes(menuTarget.value)&&!skipMenuFocus.value&&!menuOutside.value)void nextTick(()=>{if(document.activeElement===document.body)focusHost()})
})
defineExpose({focusHost})
</script>

<template>
<section ref="section" class="host-section host-library" aria-label="主机列表" tabindex="-1">
 <nav class="group-breadcrumb" aria-label="分组路径">
  <ol>
   <li v-for="(part,index) in trail" :key="part.id">
    <ChevronRight v-if="index" aria-hidden="true"/>
    <template v-if="index===trail.length-1">
     <h1 aria-current="location" :title="part.name">{{part.name}}</h1>
     <span class="group-result-count" :title="`显示 ${hosts.length} 台主机`">{{hosts.length}}</span>
    </template>
    <button v-else type="button" :title="part.name" @click="emit('selectGroup',part.id)">{{part.name}}</button>
   </li>
  </ol>
 </nav>
 <TooltipProvider v-if="hosts.length" :delay-duration="150" disable-hoverable-content>
 <div class="host-library-grid" :class="{'host-library-list':layout==='list'}" role="list">
  <DropdownMenu v-for="host in hosts" :key="host.id" context appearance="hosts" :items="menuItems(host)" @select="action(host.id,$event)" @open-change="openMenu(host.id,$event)" @interact-outside="interactOutside" @close-auto-focus="closeMenu">
   <article :ref="value=>registerCard(host.id,value)" class="host-library-card" :class="{chosen:selected===host.id,'menu-open':menuHost===host.id}" role="listitem" tabindex="0" :aria-label="`${hostTitle(host)}，${host.protocol==='serial'?'串口 '+host.address:host.username+'，'+loginMethod(host).label}，${connectedHostIds.includes(host.id)?'已连接':'未连接'}${selected===host.id?'，已选中':''}`" aria-description="双击或按 Enter 连接，按 E 编辑，右键或 Shift+F10 打开菜单" aria-keyshortcuts="Enter E Shift+F10" @click="selectHost(host.id)" @dblclick="emit('connect',host.id)" @contextmenu="selectHost(host.id)" @keydown="cardKey($event,host.id)">
    <HostSystemIcon :host="host" :tags="host.tags"/>
    <div class="host-library-identity">
     <h2 :title="hostTitle(host)">{{hostTitle(host)}}</h2>
     <p v-if="host.protocol==='serial'" :title="host.address">{{host.address}} · {{host.serial?.baudRate}} baud</p>
     <p v-else-if="host.username" class="host-account">
      <ActionTip :label="loginMethod(host).label">
       <span class="host-auth" role="img" :aria-label="loginMethod(host).label"><component :is="loginMethod(host).icon" aria-hidden="true"/></span>
      </ActionTip>
      <span aria-hidden="true">·</span>
      <span class="host-username" :title="host.username">{{host.username}}</span>
     </p>
    </div>
    <Button variant="ghost" size="icon-sm" class="host-library-edit" :disabled="readonly" :aria-label="`编辑 ${hostTitle(host)}`" title="编辑主机" @click.stop="emit('edit',host.id)" @dblclick.stop @keydown.stop><Pencil/></Button>
   </article>
  </DropdownMenu>
 </div>
 </TooltipProvider>
 <div v-else class="empty-state host-library-empty"><Search/><h2>{{ searching ? '当前分组没有匹配的主机' : '没有可显示的主机' }}</h2>
  <Button v-if="searching" size="sm" @click="emit('clearSearch')">清空搜索</Button></div>
 <Dialog v-if="rootPassword" :open="true" title="root 密码" appearance="credential" :title-icon="KeyRound" :description="currentHost(passwordHost)?.address+' · SSH '+currentHost(passwordHost)?.port" @update:open="!$event && clearPassword()">
  <CredentialSecretField :value="rootPassword" kind="密码" field-label="root 密码"/>
  <template #footer>
   <Button variant="primary" @click="copyRootPassword"><Copy aria-hidden="true"/>复制密码</Button>
  </template>
 </Dialog>
</section>
</template>

<style scoped>
.host-library{flex:1;min-width:0;min-height:0;padding:20px 22px 24px;overflow:auto;outline-offset:-2px}
.group-breadcrumb{margin:0 0 16px}
.group-breadcrumb ol{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin:0;padding:0;list-style:none}
.group-breadcrumb li{display:flex;align-items:center;gap:4px;min-width:0;max-width:100%;min-height:26px}
.group-breadcrumb li>svg{width:13px;height:13px;color:var(--muted-foreground);opacity:.65}
.group-breadcrumb button,.group-breadcrumb h1{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:22px}
.group-breadcrumb button{max-width:22ch;padding:1px 4px;border-radius:4px;color:var(--muted-foreground);font-size:13px}
.group-breadcrumb button:hover,.group-breadcrumb button:focus-visible{color:var(--foreground);background:var(--muted)}
.group-breadcrumb h1{margin:0;font-size:15px;font-weight:600;color:var(--foreground)}
.group-result-count{flex:none;margin-inline-start:3px;padding:0 6px;border-radius:6px;background:var(--muted);color:var(--muted-foreground);font-size:11px;line-height:18px;font-variant-numeric:tabular-nums}
.host-library-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(250px,100%),1fr));gap:13px 10px}
.host-library-card{display:flex;align-items:center;gap:10px;min-width:0;height:60px;padding:10px 12px;border:0;border-radius:14px;background:var(--card);color:var(--foreground);cursor:pointer;outline:none;box-shadow:inset 0 0 0 2px transparent;transition:background-color .18s,box-shadow .18s}
.host-library-card:hover{background:var(--host-card-hover,var(--muted))}
.host-library-card.chosen,.host-library-card.menu-open{box-shadow:inset 0 0 0 2px var(--selection,var(--primary))}
.host-library-card:focus-visible{box-shadow:inset 0 0 0 2px var(--selection,var(--primary))}
.host-library-card :deep(.system-icon){width:40px;height:40px;border-radius:12px;flex-shrink:0}
.host-library-card :deep(.system-icon img){width:25px;height:25px}
.host-library-card :deep(.system-icon>svg){width:23px;height:23px}
.host-library-identity{flex:1;min-width:0}
.host-library-identity h2{margin:0;font-size:13px;line-height:19px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.host-library-identity p{margin:0;font-size:11px;line-height:15px;font-weight:400;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.host-account{display:flex;align-items:center;gap:4px}
.host-auth{display:inline-flex;flex:none;align-items:center;height:15px}
.host-auth svg{width:13px;height:13px;stroke-width:1.9}
.host-auth:hover{color:var(--foreground)}
.host-username{min-width:0;overflow:hidden;text-overflow:ellipsis}
.host-library-card>.host-library-edit{flex-shrink:0;width:30px;height:30px;min-height:30px;padding:0;border:0;background:transparent;color:var(--foreground);opacity:0;pointer-events:none;transition:opacity .15s,background-color .15s}
.host-library-edit>svg{width:16px;height:16px}
.host-library-card:hover>.host-library-edit,:global(:root[data-input-method=keyboard] .host-library-card:focus-within>.host-library-edit){opacity:1;pointer-events:auto}
.host-library-card>.host-library-edit:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 8%,transparent)}
.host-library-list{grid-template-columns:minmax(0,1fr);gap:6px}
.host-library-list>.host-library-card{height:54px;border-radius:8px;padding:7px 12px}
.host-library-list>.host-library-card :deep(.system-icon){width:34px;height:34px;border-radius:8px}
.host-library-empty{padding:40px 20px;color:var(--muted-foreground)}
@media(hover:none),(pointer:coarse){.host-library-card>.host-library-edit{opacity:1;pointer-events:auto}}
@media(max-width:700px){.host-library{padding:18px}.host-library-grid{gap:10px}}
@media(max-width:540px){.host-library{padding:16px}.host-library-grid{grid-template-columns:minmax(0,1fr)}.host-library-card{padding-right:8px}.host-library-card>.host-library-edit{width:44px;height:44px;min-height:44px}.host-library-list>.host-library-card{height:60px}}
@media(prefers-reduced-motion:reduce){.host-library-card,.host-library-card>.host-library-edit{transition:none}}
</style>
