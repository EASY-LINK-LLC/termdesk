<script setup lang="ts">
import type { SftpFileTarget } from '../../shared/sftpWorkspace'
import { computed, nextTick, onMounted, onUnmounted, provide, reactive, ref, watch } from 'vue'
import { nginxTemplateKey } from './nginxTemplate'
import { supervisorTemplateKey } from './supervisorTemplate'
import { independentSurface, rdpPortal } from '../../../prototypes/rdp/renderer/controlsWindow'
import { Cloud, ShieldCheck, ChevronRight, Terminal, Server, KeyRound, Trash2, FolderSync, Settings2, Search, Plus, Folder, X, Pencil, Copy, Check, Ellipsis, PanelsTopLeft, Rows2, Square, LockKeyhole } from '@lucide/vue'
import { MAX_GROUP_DEPTH, groupId, groupRows, moveHostGroup, type GroupPlacement, type GroupRow } from '../../shared/hostGroups'
import Button from './components/ui/Button.vue'
import Input from './components/ui/Input.vue'
import Select from './components/ui/Select.vue'
import Dialog from './components/ui/Dialog.vue'
import DropdownMenu from './components/ui/DropdownMenu.vue'
import Tips from './components/ui/Tips.vue'
import AppearanceSettings from './components/AppearanceSettings.vue'
import SecuritySettings from './components/SecuritySettings.vue'
import { taskLabels } from '../../shared/security'
import { securityState, securityReady, securityPreview, lockSecurity } from './security'
import { startHostSystems } from './hostSystems'
import { notify, clearTips } from './tips'
import { isMac, shortcutLabel } from './platform'
import { notifyFormInvalid } from './formTips'
import HostSystemIcon from './components/HostSystemIcon.vue'
import FirewallTemplates from './components/operations/Templates.vue'
import type {FirewallTemplate} from '../../shared/operations'
import './components/operations/operations.css'
import {refreshSnippets} from './snippets'
import TeamWorkspace from './components/TeamWorkspace.vue'
import type { TeamTerminalTab } from './teamView'
import { Database, PanelLeftClose, PanelLeftOpen, Send, UsersRound, Wrench } from '@lucide/vue'
import DatabaseManager from './components/DatabaseManager.vue'
import ApiManager from './components/ApiManager.vue'
import ToolsPreview from './components/ToolsPreview.vue'
import VmrackServers from './components/VmrackServers.vue'
import {platformHost,indexPlatformHosts,type VmrackServer} from '../../shared/vmrack'
import HostLibrary from './components/HostLibrary.vue'
import ResizableSidebar from './components/ResizableSidebar.vue'
import VaultManager from './components/VaultManager.vue'
import type { PublicKeyPreview } from '../../shared/fido'
import HostCredentialPicker from './components/HostCredentialPicker.vue'
import HostSearchConnect from './components/HostSearchConnect.vue'
import type { HostKeySelection } from './connectionSetup'
import { hostAuthOptions } from '../../shared/vault'
import { useHostCredentials } from './hostCredentials'
import { parseQuickConnect } from '../../shared/quickConnect'
import { matchesQuickConnect, searchConnection, temporaryHost } from './quickConnect'
import FileManager from './components/FileManager.vue'
import SerialHostFields from './components/SerialHostFields.vue'
import SerialConnectionView from './components/SerialConnectionView.vue'
import { defaultSerialSettings, isSerialPath } from '../../shared/serial'
import RdpConnectionView from './components/RdpConnectionView.vue'
import ConnectionView from './components/ConnectionView.vue'
import { terminalPreferences, applySkin } from './terminalPreferences'
import { reorderTerminalTab, activeTabAfterClose, createTerminalTabFactory, terminalTabName, terminalTabNumber as formatTerminalTabNumber, type TerminalTab } from '../../shared/terminalTabs'
import type { SessionState } from '../../shared/ssh'
import type { FilePaneId } from '../../shared/sftpWorkspace'
import { createEmptyWorkspace, isSshHost, parseWorkspace, type Host, type Workspace, type WorkspaceSnapshot } from '../../shared/model'
import { formatSshCommand } from '../../shared/sshCommand'
const appVersion=import.meta.env.VITE_APP_VERSION
let stopHostSystems = () => {}
onMounted(() => { stopHostSystems = startHostSystems() })
onUnmounted(() => stopHostSystems())
const workspace = ref(createEmptyWorkspace())
const hostSearch=ref<InstanceType<typeof HostSearchConnect>>()
const hostLibraryView=ref<{focusHost(id?:string):boolean}>()
const fileManagerView=ref<{isEmpty(side:FilePaneId):boolean;retireSession(id:string):void;selectRemote(side:FilePaneId,id:string,path?:string,fileTarget?:SftpFileTarget):void;selectLocal(side:FilePaneId):Promise<void>|undefined;prepareConnection(side:FilePaneId):void}>()
const vaultRevision=ref(0)
// Per unlocked window only. Never put previews into the workspace or credential store.
const receivedPublicKeys=ref<PublicKeyPreview[]>([])
watch([()=>securityState.locked,()=>securityState.lockEpoch],()=>{receivedPublicKeys.value=[]},{flush:'sync'})
const yubiKeyHosts=ref(new Set<string>())
watch([()=>workspace.value.hosts,vaultRevision,()=>securityState.locked],async([hosts,,locked],_,onCleanup)=>{
  let current=true
  onCleanup(()=>{current=false})
  const vault=window.termdesk?.vault
  if(locked||!vault?.yubiKeyHostIds||!hosts.some(host=>isSshHost(host)&&host.auth==='key')){
    yubiKeyHosts.value.clear()
    return
  }
  try{
    const ids=await vault.yubiKeyHostIds()
    if(current)yubiKeyHosts.value=new Set(ids)
  }catch{
    // The host's configured authentication type remains available if the vault is unavailable.
    if(current)yubiKeyHosts.value.clear()
  }
})
const sessionStates = reactive<Record<string,SessionState>>({})
const sessionIds=reactive<Record<string,string>>({})
const unreadOutput=reactive<Record<string,boolean>>({})
const windowFocused=ref(document.hasFocus()),windowVisible=ref(document.visibilityState==='visible')
function clearViewedOutput(){if(windowFocused.value&&windowVisible.value)for(const id of visibleTabIds.value)delete unreadOutput[id]}
function windowFocus(){windowFocused.value=true;clearViewedOutput()}
function windowBlur(){windowFocused.value=false}
function visibilityChanged(){windowVisible.value=document.visibilityState==='visible';clearViewedOutput()}
function recordOutput(id:string){if(topTabs.value.some(tab=>tab.id===id)&&!(visibleTabIds.value.includes(id)&&windowFocused.value&&windowVisible.value))unreadOutput[id]=true}
function recordSession(tabId:string,id:string){
 if(!connectionEntries.value.some(tab=>tab.id===tabId))return
 const changed=sessionIds[tabId] && sessionIds[tabId]!==id
 sessionIds[tabId]=id
 delete unreadOutput[tabId]
 completeSftpConnection(tabId)
 if(changed)void nextTick(()=>{
   if(sessionIds[tabId]!==id||sessionStates[tabId]!=='connected')return
   for(const side of filePaneIds)if(paneConnections[side]===tabId)fileManagerView.value?.selectRemote(side,id)
 })
}
function recordState(tabId:string,state:SessionState){if(!connectionEntries.value.some(tab=>tab.id===tabId))return;sessionStates[tabId]=state;completeSftpConnection(tabId)}
type ConnectionHandle={showConnectionDetails():void;showSftpConnection():void;focusTerminal():boolean}
const connectionViews=new Map<string,ConnectionHandle>()
const savedConnectionIds=new Map<string,string>()
const connectionHostSnapshots=new Map<string,string|undefined>()
function setConnectionView(id:string,view:unknown){if(view)connectionViews.set(id,view as ConnectionHandle);else connectionViews.delete(id)}
const fileHosts = computed(() => workspace.value.hosts.filter(host => host.protocol !== 'serial'))
const fileSessions=computed(()=>connectionEntries.value.filter(t=>isSshHost(t.host)&&sessionStates[t.id]==='connected'&&sessionIds[t.id]).map(t=>{const host=t.host;return {id:sessionIds[t.id],name:connectionName(t),kind:('ordinal' in t?'terminal':'sftp') as 'terminal'|'sftp',address:host.address,port:host.port,tags:[...host.tags],username:host.username,hostId:host.id}}))
const tabSearchOpen=ref(false),tabQuery=ref(''),tabChoice=ref(0)
const tabResults=computed(()=>[
  {id:'library',name:'主机库',detail:'主机与分组'},
  {id:'sftp',name:'SFTP',detail:'文件管理'},
  ...topTabs.value.map(t=>'team' in t
    ? {id:t.id,name:t.name,detail:'团队 · '+t.label}
    : {id:t.id,name:terminalTabName(t),detail:t.host.protocol==='serial'
      ? t.host.address+' · '+t.host.serial?.baudRate+' baud'
      : t.host.username+'@'+t.host.address+':'+t.host.port})
].filter(t=>(t.name+' '+t.detail).toLowerCase().includes(tabQuery.value.toLowerCase())))
function openTabSearch(){tabQuery.value='';tabChoice.value=0;tabSearchOpen.value=true}
function jumpTab(id:string){tabSearchOpen.value=false;if(id==='library')returnToLibrary();else if(id==='sftp')navigate('sftp');else activateTab(id)}
function moveTabChoice(delta:number){const count=tabResults.value.length;if(count)tabChoice.value=(tabChoice.value+delta+count)%count;void nextTick(()=>(rdpPortal.value||document).querySelector('.tab-jump-row.highlighted')?.scrollIntoView({block:'nearest'}))}
watch(tabQuery,()=>tabChoice.value=0)
let pendingSaves = 0
const loaded = ref(false), loadFailed = ref(false), saving = ref(false), saveError = ref('')
const isDesktop = Boolean(window.termdesk)
const locking = ref(false)
const canLock = computed(() => !securityPreview && securityReady.value && securityState.configured && !securityState.locked && !securityState.error && !locking.value)
const lockShortcutLabel = shortcutLabel('L',true)
async function lockWorkspace() {
  if (!canLock.value) return
  locking.value = true
  try { await lockSecurity() }
  catch (error) { notify(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '锁定失败，请重试。', 'error') }
  finally { locking.value = false }
}
function lockShortcut(event: KeyboardEvent) {
  if (event.isComposing || !event.shiftKey || event.altKey || event.metaKey === event.ctrlKey || event.key.toLowerCase() !== 'l') return
  event.preventDefault()
  event.stopImmediatePropagation()
  if (!event.repeat) void lockWorkspace()
}
const libraryPage = ref('hosts'), sftpTab = ref(false)
const page = computed(() => sftpTab.value ? 'sftp' : libraryPage.value)
const group = ref(''), query = ref(''), selected = ref('')
const tabs = ref<TerminalTab[]>([]), activeTab = ref('')
const teamTerminals=ref<TeamTerminalTab[]>([])
const activeTeam=computed(()=>teamTerminals.value.find(tab=>tab.id===activeTab.value))
// Order the window tabs independently of the personal connection registry.
const tabOrder=ref<string[]>([])
const windowTabs=computed(() => [...tabs.value,...teamTerminals.value])
watch(windowTabs,items=>{
  const ids=new Set(items.map(tab=>tab.id))
  const retained=tabOrder.value.filter(id=>ids.delete(id))
  tabOrder.value=[...retained,...ids]
},{flush:'sync'})
const topTabs=computed(()=>{
  const items=new Map(windowTabs.value.map(tab=>[tab.id,tab] as const))
  return tabOrder.value.map(id=>items.get(id)!)
})
function syncTeamTabs(next:TeamTerminalTab[]){
  for(const old of teamTerminals.value){
    if(next.some(t=>t.id===old.id))continue
    delete unreadOutput[old.id]
    if(activeTab.value===old.id)activeTab.value=''
  }
  teamTerminals.value=next
}
function closeTeamTab(tab:TeamTerminalTab){
  const next=activeTabAfterClose(topTabs.value,tab.id,activeTab.value)
  tab.close()
  if(next&&activeTab.value!==next)activateTab(next)
}
const sidebarOpen = reactive({ personal: true, team: true })
const sidebarScope = computed(() => libraryPage.value === 'team' ? 'team' : 'personal')
const sidebarExpanded = computed(() => sidebarOpen[sidebarScope.value])
const sidebarLabel = computed(() => sidebarExpanded.value ? '收起侧边栏' : '展开侧边栏')
interface SftpConnection {id:string;host:Host;owner:FilePaneId}
const sftpConnections=ref<SftpConnection[]>([])
const connectionEntries=computed((): (TerminalTab|SftpConnection)[]=>[...tabs.value,...sftpConnections.value])
function terminalTabNumber(tab:TerminalTab){return formatTerminalTabNumber(tab)}
function connectionName(entry:TerminalTab|SftpConnection){return 'ordinal' in entry?terminalTabName(entry):entry.host.name}
const tabMenuId=ref(''),tabMenuOutside=ref(false),renamingTab=ref(''),renameDraft=ref(''),terminalStage=ref<HTMLElement>()
interface SplitGroup {id:string;tabs:string[];weights:number[]}
const splitGroups=ref<SplitGroup[]>([])
const activeSplit=computed(()=>splitGroups.value.find(group=>group.tabs.includes(activeTab.value)))
const visibleTabIds=computed(()=>activeTab.value?(activeSplit.value?.tabs||[activeTab.value]):[])
let renameInput:HTMLInputElement|undefined,stopSplitResize=()=>{}
const filePaneIds:FilePaneId[]=['left','right']
const pendingSftpTabs=reactive<Record<FilePaneId,string>>({left:'',right:''}),paneConnections=reactive<Record<FilePaneId,string>>({left:'',right:''})
const sftpConnectionTargets=reactive<Record<FilePaneId,HTMLElement|null>>({left:null,right:null})
const paneRdp=computed(()=>{
 const target=(side:FilePaneId)=>{
  const tab=tabs.value.find(t=>t.id===paneConnections[side]&&t.host.protocol==='rdp')
  return tab?{tabId:tab.id,name:connectionName(tab),session:sessionStates[tab.id]==='connected'?sessionIds[tab.id]||'':''}:undefined
 }
 return {left:target('left'),right:target('right')}
})
// ActiveX needs a visible HWND to start the login and host certificate prompts.
// Return to the requesting pane only if the user stayed on this connection.
function recordRdpSession(tabId:string,session:string){
 const fresh=sessionIds[tabId]!==session
 recordSession(tabId,session)
 if(!fresh||window.termdesk?.window?.platform!=='win32'||!rdpSetupTarget(tabId))return
 activateTab(tabId,false)
 const stop=watch(()=>[activeTab.value,securityState.locked,sessionIds[tabId],sessionStates[tabId]] as const,([selected,locked,id,state])=>{
  if(locked||selected!==tabId||id!==session||state==='error'||state==='closed'){stop();return}
  if(state==='connected'){
   stop()
   if(filePaneIds.some(side=>paneRdp.value[side]?.session===session))navigate('sftp')
  }
 })
}
async function prepareWindowsPlugin(session:string){
 const target=filePaneIds.map(side=>paneRdp.value[side]).find(pane=>pane?.session===session)
 const bridge=window.termdesk?.rdp
 if(!target||!session||!bridge||securityState.locked||activeTab.value||page.value!=='sftp')return
 activateTab(target.tabId,false)
 await nextTick()
 const current=()=>!securityState.locked&&activeTab.value===target.tabId&&sessionIds[target.tabId]===session
 if(!current())return
 try{
  await bridge.sendFilePlugin(session)
  if(current())notify('已提交插件粘贴指令。请在远端打开 TermDeskFiles.exe，再返回 SFTP。','info')
 }catch(error){
  if(current())notify(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'插件发送失败','error')
 }
}
function rdpSetupTarget(id:string){
 if(activeTab.value||page.value!=='sftp'||securityState.locked||rdpObstructed.value)return null
 const side=filePaneIds.find(s=>paneRdp.value[s]?.tabId===id&&!paneRdp.value[s]?.session)
 return side?sftpConnectionTargets[side]:null
}
const sftpConnecting=computed(()=>({left:Boolean(pendingSftpTabs.left),right:Boolean(pendingSftpTabs.right)}))
function setSftpConnectionTarget(element:HTMLElement|null,side:FilePaneId){sftpConnectionTargets[side]=element}
const createTerminalTab = createTerminalTabFactory()
const connectedHosts = computed(()=>new Set(tabs.value.filter(t=>sessionStates[t.id]==='connected').map(t=>t.host.id)))
watch(activeTab,async()=>{await nextTick();document.querySelector('.top-session-tab.selected')?.scrollIntoView({block:'nearest',inline:'nearest',behavior:'auto'})})
watch(activeTab,clearViewedOutput,{flush:'sync'})
watch(visibleTabIds,clearViewedOutput)
watch(()=>activeSplit.value?.id,()=>stopSplitResize())
const editing = ref(false), groupDialog = ref(false), deleting = ref(false), removingHostId=ref(''),groupName = ref('')
const renamingGroup = ref('')
const removingGroup = ref('')
const groupRemovalBusy = ref(false)
const removeGroupHosts = ref(false)
const draft = reactive<Host>({ id: '', name: '', address: '', protocol:'ssh',domain:'',port: 22, username: 'root', group: '', tags: [], favorite: false, auth: 'password', note: '' })
const tagText = ref(''), editingId = ref('')
const rows = computed(() => groupRows(workspace.value.groups))
const nameOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
const byGroup = computed(() => new Map(rows.value.map(row => [row.id, row])))
const groupParent = ref('')
const expandedGroups = ref(new Set<string>())
const sortedGroups = computed(() => groupRows(workspace.value.groups, nameOrder))
const visibleGroups = computed(() => sortedGroups.value.filter(row =>
  row.lineage.slice(0, -1).every(id => expandedGroups.value.has(id))
))
const groupNav = ref<HTMLElement>()
watch([groupNav, group], () => {
  groupNav.value?.querySelector('.group-select.selected')?.scrollIntoView({block: 'nearest'})
}, {flush: 'post'})
const branches = computed(() => new Set(rows.value.map(row => row.parent)))
const groupCounts = computed(() => {
  const counts = new Map<string, number>()
  for (const host of workspace.value.hosts) {
    for (const id of byGroup.value.get(host.group)?.lineage ?? [host.group]) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return counts
})
const removalHostCount = computed(() => groupCounts.value.get(removingGroup.value) ?? 0)
function toggleGroup(id: string) {
  if (expandedGroups.value.has(id)) expandedGroups.value.delete(id)
  else expandedGroups.value.add(id)
}
const groupDragType = 'application/x-termdesk-host-group'
const canDragGroup = computed(() => loaded.value && !loadFailed.value && !saving.value && (securityPreview || !securityState.locked))
const draggedGroup = ref('')
const groupDrop = ref<{target:string; placement:GroupPlacement}>()
let expandTimer: ReturnType<typeof setTimeout> | undefined
function clearGroupDrop() {
  clearTimeout(expandTimer)
  groupDrop.value = undefined
}
function resetGroupDrag() {
  clearGroupDrop()
  draggedGroup.value = ''
}
watch([() => workspace.value.groups, canDragGroup, page, activeTab], resetGroupDrag)
onUnmounted(resetGroupDrag)
function startGroupDrag(event: DragEvent, id: string) {
  if (!canDragGroup.value || !event.dataTransfer) { event.preventDefault(); return }
  draggedGroup.value = id
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData(groupDragType, id)
}
function overGroup(event: DragEvent, target: string) {
  const id = draggedGroup.value
  if (!id || !event.dataTransfer || !canDragGroup.value) return
  event.preventDefault()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const offset = (event.clientY - rect.top) / rect.height
  const placement = !target ? 'inside' : offset < .23 ? 'before' : offset > .77 ? 'after' : 'inside'
  if (target === id || byGroup.value.get(target)?.lineage.includes(id)) {
    clearGroupDrop()
    event.dataTransfer.dropEffect = 'none'
    return
  }
  event.dataTransfer.dropEffect = 'move'
  if (groupDrop.value?.target === target && groupDrop.value.placement === placement) return
  clearGroupDrop()
  groupDrop.value = {target, placement}
  if (target && placement === 'inside' && branches.value.has(target) && !expandedGroups.value.has(target))
    expandTimer = setTimeout(() => expandedGroups.value.add(target), 600)
}
function leaveGroup(event: DragEvent, target: string) {
  if (groupDrop.value?.target === target && !(event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget))) clearGroupDrop()
}
async function dropGroup(event: DragEvent, target: string) {
  const id = draggedGroup.value, drop = groupDrop.value
  if (!id) return
  event.preventDefault()
  resetGroupDrag()
  if (!canDragGroup.value || !drop || drop.target !== target || event.dataTransfer?.getData(groupDragType) !== id) return
  const original = workspace.value.groups
  let groups
  try { groups = moveHostGroup(original, id, target, drop.placement, nameOrder) }
  catch (error) { notify(error instanceof Error ? error.message : '无法移动分组', 'error'); return }
  if (groups === original) return
  if (!await changeLibrary(() => {
    if (original !== workspace.value.groups) throw new Error('分组已变更，请重新拖动')
    return {...workspace.value, groups}
  })) return
  for (const ancestor of byGroup.value.get(id)?.lineage.slice(0, -1) ?? []) expandedGroups.value.add(ancestor)
  notify('分组已移动')
}
const hostGroupOptions = computed(() => [{value:'', label:'未分组'}, ...rows.value.map(row => ({value:row.id, label:row.path}))])
const parentOptions = computed(() => {
  const id = renamingGroup.value
  const descendants = rows.value.filter(row => row.lineage.includes(id))
  const height = Math.max(1, ...descendants.map(row => row.lineage.length - row.lineage.indexOf(id)))
  const allowed = rows.value.filter(row => !row.lineage.includes(id) && row.lineage.length + height <= MAX_GROUP_DEPTH)
  return [{value:'', label:'顶级'}, ...allowed.map(row => ({value:row.id, label:row.path}))]
})
function matchesGroup(id: string) {
  return id === group.value
}
const serialPath = ref(''), serialSettings = ref({...defaultSerialSettings})
type HostProtocol = NonNullable<Host['protocol']>
const createHostDialogs = [
 { value:'ssh', label:'SSH', title:'新增 Linux SSH' },
 { value:'rdp', label:'RDP', title:'新增 Windows RDP' },
 { value:'serial', label:'串口', title:'新增串口' }
] as const
const hostDialogs = [...createHostDialogs, { value:'edit', title:'编辑主机' }] as const
const hostDialogMode = ref<HostProtocol | 'edit'>('ssh')
function setProtocol(value:string) {
 if(value!=='ssh' && value!=='rdp' && value!=='serial')return
 const previous=draft.protocol || 'ssh'
 draft.protocol=value
 if(value==='serial') { hostCredentials.setMethod('password'); hostCredentials.choose(''); return }
 if(previous==='serial' && !draft.username)draft.username=value==='rdp'?'administrator':'root'
 if(previous==='serial' && !draft.port)draft.port=value==='rdp'?3389:22
 if(draft.port===(previous==='rdp'?3389:22))draft.port=value==='rdp'?3389:22
 if(draft.username===(previous==='rdp'?'administrator':'root'))draft.username=value==='rdp'?'administrator':'root'
 if(value==='rdp')hostCredentials.setMethod('password')
 else draft.domain=''
 if(previous==='serial' && !hostCredentials.initialized.value)void hostCredentials.refresh()
}
const hostSaving=ref(false),hostCredentials=useHostCredentials(draft,editing)
// Resolve the saved login before showing editable fields.
const preparingHostEdit = computed(() => draft.protocol!=='serial' && editing.value && !!editingId.value && !hostCredentials.initialized.value)
watch(preparingHostEdit, (pending, _, onCleanup) => {
  if (!pending) return
  // A newer interaction in the workspace supersedes the pending edit.
  const dismiss = () => { editing.value = false }
  const onKey = (event: KeyboardEvent) => {
    if (!event.repeat && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) dismiss()
  }
  document.addEventListener('pointerdown', dismiss, true)
  document.addEventListener('keydown', onKey, true)
  onCleanup(() => {
    document.removeEventListener('pointerdown', dismiss, true)
    document.removeEventListener('keydown', onKey, true)
  })
})
const rdpObstructed=computed(()=>!independentSurface.value&&(editing.value||groupDialog.value||Boolean(removingGroup.value)||deleting.value||tabSearchOpen.value||Boolean(tabMenuId.value)||Boolean(renamingTab.value)))
watch(rdpObstructed,value=>{void window.termdesk?.rdp?.obstruct(value).catch(()=>{})},{flush:'sync'})
let saveQueue = Promise.resolve()
const quickTarget=computed(()=>parseQuickConnect(query.value))
const filtered = computed(() => {
  const search = query.value.trim().toLowerCase()
  return workspace.value.hosts
    .filter(host => matchesGroup(host.group) && (
      [host.name, host.address, host.username, ...host.tags].join(' ').toLowerCase().includes(search)
      || quickTarget.value && matchesQuickConnect(host, quickTarget.value)
    ))
    .sort((a, b) => nameOrder.compare(a.name, b.name))
})
const quickConnection=computed(()=>searchConnection(query.value,workspace.value.hosts,filtered.value,selected.value))
const removingHost=computed(()=>workspace.value.hosts.find(host=>host.id===removingHostId.value))
const active = computed(() => activeTeam.value || tabs.value.find(h => h.id === activeTab.value))
const hasLibrarySidebar = computed(() => !active.value && page.value !== 'sftp')
const workspaceTip=computed(()=>loadFailed.value?{message:'读取配置失败：已保留原文件，当前修改不会保存。',tone:'error' as const}:saveError.value?{message:saveError.value,tone:'error' as const}:saving.value?{message:'保存中…',tone:'info' as const}:undefined)
let workspaceRevision=-1
let stopWorkspace=()=>{},stopVault=()=>{}
function applyWorkspace(snapshot:WorkspaceSnapshot){
  if(snapshot.revision<=workspaceRevision)return
  workspace.value=snapshot.data?parseWorkspace(snapshot.data):createEmptyWorkspace()
  workspaceRevision=snapshot.revision
  for (const tab of connectionEntries.value) {
    if (!tab.host.id.startsWith('quick-')) continue
    const saved = libraryHost(tab.host.id.slice(6))
    if (saved && saved.address === tab.host.address && saved.port === tab.host.port) {
      savedConnectionIds.set(tab.id,saved.id)
      connectionHostSnapshots.set(tab.id,JSON.stringify(saved))
      tab.host = {...tab.host,id:saved.id}
    }
  }
  if(group.value&&!byGroup.value.has(group.value))group.value=''
  if(selected.value&&!libraryHost(selected.value))selected.value=''
}
function focusSecurityWindow(){void window.termdesk?.security?.focusTask()}
async function newWorkspaceWindow(){
  try{await window.termdesk?.window?.create()}
  catch(error){notify(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'无法打开新窗口','error')}
}
onMounted(async () => {
  let initialHost:Host|undefined
  try {
    const desktop=window.termdesk
    if(desktop){
      stopWorkspace=desktop.onWorkspaceChange(snapshot=>{
        applyWorkspace(snapshot)
        if(snapshot.imported)void refreshSnippets()
      })
      stopVault=desktop.onVaultChange(()=>{if(!securityState.locked)vaultRevision.value++})
      initialHost=(await desktop.window?.bootstrap())?.host
      applyWorkspace(await desktop.snapshot())
    }else{
      const data=localStorage.getItem('termdesk-preview-v1')
      if(data)workspace.value=parseWorkspace(JSON.parse(data))
    }
  }
  catch { loadFailed.value = true }
  finally { if(initialHost)openTerminal(initialHost);loaded.value = true }
  document.addEventListener('keydown', newWindowShortcut, true)
  document.addEventListener('keydown', shortcut)
  document.addEventListener('keydown', lockShortcut, true)
  document.addEventListener('invalid',notifyFormInvalid,true)
  document.addEventListener('pointerdown',pointerMode,true)
  document.addEventListener('keydown',keyboardMode,true)
  windowFocused.value=document.hasFocus();windowVisible.value=document.visibilityState==='visible'
  window.addEventListener('focus',windowFocus);window.addEventListener('blur',windowBlur)
  document.addEventListener('visibilitychange',visibilityChanged)
})
onUnmounted(() => { stopWorkspace();stopVault();stopSplitResize();clearTips(); document.removeEventListener('keydown',newWindowShortcut,true);document.removeEventListener('keydown',shortcut);document.removeEventListener('keydown',lockShortcut,true);document.removeEventListener('invalid',notifyFormInvalid,true);document.removeEventListener('pointerdown',pointerMode,true);document.removeEventListener('keydown',keyboardMode,true);window.removeEventListener('focus',windowFocus);window.removeEventListener('blur',windowBlur);document.removeEventListener('visibilitychange',visibilityChanged) })
watch(()=>terminalPreferences.value.theme,applySkin,{immediate:true})
watch(()=>securityState.locked,locked=>{if(locked){resetTabDrag();editing.value=false;groupDialog.value=false;removingGroup.value='';deleting.value=false;tabSearchOpen.value=false;renamingTab.value='';tabMenuId.value='';stopSplitResize()}else vaultRevision.value++})
function pointerMode(){document.documentElement.dataset.inputMethod='pointer'}
function keyboardMode(e:KeyboardEvent){if(['Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(e.key))document.documentElement.dataset.inputMethod='keyboard'}
function terminalControlKey(event:KeyboardEvent){
  return event.ctrlKey && event.target instanceof Element && !!event.target.closest('.xterm')
}
function newWindowShortcut(event:KeyboardEvent){
  if(terminalControlKey(event))return
  if(!window.termdesk?.window||securityState.locked||event.shiftKey||event.altKey||event.key.toLowerCase()!=='n')return
  if(isMac ? !event.metaKey||event.ctrlKey : !event.ctrlKey||event.metaKey)return
  event.preventDefault()
  event.stopPropagation()
  if(!event.repeat)void newWorkspaceWindow()
}
function shortcut(e: KeyboardEvent) {
  if(securityState.locked||renamingTab.value)return
  if(e.ctrlKey&&e.key==='Tab'){
    e.preventDefault()
    const ids=['library','sftp',...topTabs.value.map(t=>t.id)]
    const id=activeTab.value||(page.value==='sftp'?'sftp':'library')
    jumpTab(ids[(ids.indexOf(id)+(e.shiftKey?-1:1)+ids.length)%ids.length])
    return
  }
  if(terminalControlKey(e))return
  if(e.metaKey&&!e.ctrlKey&&e.key.toLowerCase()==='j'){e.preventDefault();openTabSearch();return}
  if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault();navigate('settings');return }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault();navigate('hosts');void nextTick(()=>hostSearch.value?.focus()) }
}
function navigate(value: string) {
  sftpTab.value = value === 'sftp'
  if (!sftpTab.value) libraryPage.value = value
  activeTab.value = ''
}
function enterTeamWorkspace() {
  sidebarOpen.team = true
  navigate('team')
}
function returnToLibrary() {
  navigate(activeTab.value || sftpTab.value ? libraryPage.value : 'hosts')
}
const draggedTab = ref('')
const tabDrop = ref<{ id: string, after: boolean }>()
const previewTabOrder = computed(() => {
  const placement = tabDrop.value
  if (!placement) return undefined
  const preview = reorderTerminalTab(topTabs.value, draggedTab.value, placement.id, placement.after)
  return new Map(preview.map((tab, index) => [tab.id, index]))
})
function startTabDrag(event: DragEvent, id: string) {
  if (!event.dataTransfer) return
  draggedTab.value = id
  const element = event.currentTarget as HTMLElement
  const rect = element.getBoundingClientRect()
  event.dataTransfer.setDragImage(element, event.clientX - rect.left, event.clientY - rect.top)
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('application/x-termdesk-tab', id)
}
function resetTabDrag() {
  draggedTab.value = ''
  tabDrop.value = undefined
}
function tabPlacement(event: DragEvent) {
  const strip = event.currentTarget as HTMLElement
  // Siblings keep their relative order as the dragged tab's placeholder moves.
  const elements = Array.from(strip.querySelectorAll<HTMLElement>('[data-tab-id]'))
    .filter(element => element.dataset.tabId !== draggedTab.value)
  for (const element of elements) {
    const rect = element.getBoundingClientRect()
    if (event.clientX < rect.left + rect.width / 2) return { id: element.dataset.tabId!, after: false }
  }
  const last = elements.at(-1)
  if (last) return { id: last.dataset.tabId!, after: true }
}
function overTabStrip(event: DragEvent) {
  if (!draggedTab.value || !event.dataTransfer) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  tabDrop.value = tabPlacement(event)
}
function leaveTabStrip(event: DragEvent) {
  const strip = event.currentTarget as HTMLElement
  if (!(event.relatedTarget instanceof Node) || !strip.contains(event.relatedTarget)) tabDrop.value = undefined
}
function dropTab(event: DragEvent) {
  if (!draggedTab.value) return
  event.preventDefault()
  const placement = tabPlacement(event)
  if (placement) tabOrder.value = reorderTerminalTab(topTabs.value, draggedTab.value, placement.id, placement.after).map(t=>t.id)
  resetTabDrag()
}
function shiftTab(event: KeyboardEvent, id: string, direction: number) {
  const index = topTabs.value.findIndex(tab => tab.id === id)
  const neighbor = topTabs.value[index + direction]
  if (!neighbor) return
  const button = event.currentTarget as HTMLElement
  tabOrder.value = reorderTerminalTab(topTabs.value, id, neighbor.id, direction > 0).map(t=>t.id)
  void nextTick(() => button.focus())
}
function activateTab(id:string,focus=true){
  if(!topTabs.value.some(tab=>tab.id===id))return
  sftpTab.value=false
  activeTab.value=id
  if(focus)void nextTick(()=>{
    if(activeTab.value!==id||renamingTab.value)return
    if(activeTeam.value)activeTeam.value.focus()
    else connectionViews.get(id)?.focusTerminal()
  })
}
function focusPane(id:string){if(visibleTabIds.value.includes(id))activeTab.value=id}
function tabMenuItems(tab:TerminalTab){const count=splitGroups.value.find(group=>group.tabs.includes(tab.id))?.tabs.length||1;return[
 {id:'duplicate',label:'复制标签',icon:Copy,disabled:tabs.value.length>=32,reason:'最多打开 32 个终端'},
 {id:'new-window',label:'在新窗口复制',icon:PanelsTopLeft,disabled:!window.termdesk?.window?.duplicate,reason:'独立窗口仅在桌面版提供'},
 {id:'rename',label:'重命名',icon:Pencil},
 {id:'split',label:'水平分屏',icon:Rows2,disabled:!isSshHost(tab.host)||tabs.value.length>=32||count>=4,reason:tab.host.protocol==='serial'?'每个串口设备仅支持一个连接':tab.host.protocol==='rdp'?'RDP 使用独立桌面视图':count>=4?'同一工作区最多显示 4 个终端':'最多打开 32 个终端'},
 ...(count>1?[{id:'single',label:'恢复单终端视图',icon:Square}]:[]),
 {id:'close',label:'关闭',icon:X},
 ]}
function onTabMenu(id:string,action:string){const tab=tabs.value.find(value=>value.id===id);if(!tab||tabMenuItems(tab).find(item=>item.id===action)?.disabled)return;tabMenuId.value='';switch(action){case'duplicate':duplicateTab(tab);break;case'new-window':void duplicateWindow(tab);break;case'rename':beginRename(tab);break;case'split':splitTab(tab);break;case'single':singleTerminal(id);break;case'close':closeConnection(id);break}}
function menuOpen(id:string,open:boolean){if(open)tabMenuOutside.value=false;tabMenuId.value=open?id:tabMenuId.value===id?'':tabMenuId.value}
function afterTabMenu(event:Event){if(event.defaultPrevented)return;if(tabMenuOutside.value){event.preventDefault();return}event.preventDefault();if(renamingTab.value){void nextTick(()=>renameInput?.focus());return}if(!tabSearchOpen.value)void nextTick(()=>connectionViews.get(activeTab.value)?.focusTerminal())}
function setRenameInput(value:unknown){renameInput=value instanceof HTMLInputElement?value:undefined}
function beginRename(tab:TerminalTab){activateTab(tab.id,false);renameDraft.value=tab.title||tab.host.name;renamingTab.value=tab.id;void nextTick(()=>{renameInput?.focus();renameInput?.select()})}
function finishRename(id:string,restoreFocus=false){if(renamingTab.value!==id)return;const tab=tabs.value.find(value=>value.id===id),title=renameDraft.value.replace(/[\u0000-\u001f\u007f]/g,'').trim().slice(0,128);if(tab){if(title&&title!==tab.host.name)tab.title=title;else delete tab.title}renamingTab.value='';if(restoreFocus)void nextTick(()=>{if(activeTab.value===id)connectionViews.get(id)?.focusTerminal()})}
function cancelRename(){const id=renamingTab.value;renamingTab.value='';void nextTick(()=>{if(activeTab.value===id)connectionViews.get(id)?.focusTerminal()})}
function duplicateTab(tab:TerminalTab){const id=openTerminal(tab.host),copy=tabs.value.find(value=>value.id===id);if(copy&&tab.title)copy.title=tab.title}
async function duplicateWindow(tab:TerminalTab){await duplicateHostWindow(tab.host)}
async function duplicateHostWindow(host:Host){if(!window.termdesk?.window?.duplicate){notify('独立窗口仅在桌面版提供','info');return}try{await window.termdesk.window.duplicate(JSON.parse(JSON.stringify(host)))}catch(error){notify(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'无法打开独立终端窗口','error')}}
function splitTab(tab:TerminalTab){
 if(!isSshHost(tab.host))return
 const group=splitGroups.value.find(value=>value.tabs.includes(tab.id));if(group&&group.tabs.length>=4)return
 const id=openTerminal(tab.host);if(!id)return;const copy=tabs.value.find(value=>value.id===id);if(copy&&tab.title)copy.title=tab.title
 if(group){const index=group.tabs.indexOf(tab.id),weight=group.weights[index]/2;group.tabs.splice(index+1,0,id);group.weights.splice(index,1,weight,weight)}
 else splitGroups.value.push({id:crypto.randomUUID(),tabs:[tab.id,id],weights:[.5,.5]})
}
function singleTerminal(id:string){stopSplitResize();splitGroups.value=splitGroups.value.filter(group=>!group.tabs.includes(id));activateTab(id)}
function paneStyle(id:string){const ids=visibleTabIds.value,index=ids.indexOf(id);if(index<0)return{};const weights=activeSplit.value?.weights||[1];return{top:weights.slice(0,index).reduce((sum,value)=>sum+value,0)*100+'%',height:weights[index]*100+'%'}}
function separatorTop(index:number){return(activeSplit.value?.weights.slice(0,index+1).reduce((sum,value)=>sum+value,0)||0)*100+'%'}
function resizeSplit(group:SplitGroup,index:number,first:number){const total=group.weights[index]+group.weights[index+1],height=terminalStage.value?.clientHeight||1,min=Math.min(120/height,total/2),value=Math.max(min,Math.min(total-min,first));group.weights.splice(index,2,value,total-value)}
function startSplitResize(event:PointerEvent,index:number){
 if(event.button!==0||!activeSplit.value||!terminalStage.value)return
 event.preventDefault();stopSplitResize();const group=activeSplit.value,start=event.clientY,first=group.weights[index],height=terminalStage.value.clientHeight;if(!height)return
 const move=(value:PointerEvent)=>{if(value.pointerId===event.pointerId&&splitGroups.value.includes(group))resizeSplit(group,index,first+(value.clientY-start)/height)}
 const end=(value:PointerEvent)=>{if(value.pointerId===event.pointerId)stopSplitResize()}
 const previous=document.body.style.userSelect,previousCursor=document.body.style.cursor;document.body.style.userSelect='none';document.body.style.cursor='row-resize'
 const cleanup=()=>{document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',end);document.removeEventListener('pointercancel',end);window.removeEventListener('blur',cleanup);document.body.style.userSelect=previous;document.body.style.cursor=previousCursor;stopSplitResize=()=>{}}
 stopSplitResize=cleanup;document.addEventListener('pointermove',move);document.addEventListener('pointerup',end);document.addEventListener('pointercancel',end);window.addEventListener('blur',cleanup,{once:true})
}
function splitKey(event:KeyboardEvent,index:number){const group=activeSplit.value;if(!group)return;if(event.key==='ArrowUp'||event.key==='ArrowDown'){event.preventDefault();resizeSplit(group,index,group.weights[index]+(event.key==='ArrowUp'?-.05:.05))}else if(event.key==='Home'){event.preventDefault();group.weights=group.weights.map(()=>1/group.tabs.length)}}
provide(nginxTemplateKey, {
  read: key => workspace.value.nginxTemplates?.[key],
  save: (key, original, text) => persistHostWorkspace(() => {
    const templates=workspace.value.nginxTemplates
    const current=templates?.[key]
    if (current !== original && current !== text) throw new Error('模板已在其他窗口更新，请重新打开「生成配置」')
    return {...workspace.value, nginxTemplates:{...templates,[key]:text}}
  })
})
provide(supervisorTemplateKey, {
  read: () => workspace.value.supervisorTemplate,
  save: (original, text) => persistHostWorkspace(() => {
    const current = workspace.value.supervisorTemplate
    if (current !== original && current !== text) throw new Error('模板已在其他窗口更新，请重新打开「生成配置」')
    return {...workspace.value, supervisorTemplate:text}
  })
})
async function commitFirewallTemplate(original:FirewallTemplate|undefined,next?:FirewallTemplate){
 await persistHostWorkspace(()=>{
   const entries=[...(workspace.value.firewallTemplates??[])]
   const index=entries.findIndex(t=>t.id===(original?.id??next?.id))
   if(JSON.stringify(entries[index])!==JSON.stringify(original))throw new Error('模板已被其他窗口修改，请重新打开')
   if(next){if(index<0)entries.push(next);else entries[index]=next}
   else if(index>=0)entries.splice(index,1)
   return {...workspace.value,firewallTemplates:entries}
 })
}
async function importPlatformServers(servers:VmrackServer[],target:string,protocol:'ssh'|'rdp'){
 let added=0
 await persistHostWorkspace(()=>{
   if(target&&!byGroup.value.has(target))throw new Error('目标分组已变化，请重新选择')
   const hosts=[...workspace.value.hosts]
   const index=indexPlatformHosts(hosts)
   for(const server of servers){
     if(index.find(server,protocol))continue
     const host=platformHost(server,target,protocol)
     index.add(host);hosts.push(host)
     added++
   }
   return {...workspace.value,hosts}
 })
 return added
}
function selectGroup(value: string) {
  if (value && branches.value.has(value)) {
    toggleGroup(value)
    if (group.value === value) return
  }
  group.value = value
  selected.value = ''
  navigate('hosts')
}
let editedHostSnapshot:string|undefined
function openHost(protocol: HostProtocol, h?: Host) {
 if(hostSaving.value)return
 hostDialogMode.value=h?'edit':protocol
 editedHostSnapshot=JSON.stringify(h)
 editingId.value=h?.id || ''
 serialPath.value=h?.protocol==='serial'?h.address:''
 serialSettings.value={...(h?.serial || defaultSerialSettings)}
 delete draft.serial
 Object.assign(draft, {
   id:crypto.randomUUID(),name:'',address:'',protocol,domain:'',group:group.value,favorite:false,note:'',
   port:protocol==='ssh'?22:protocol==='rdp'?3389:0,
   username:protocol==='ssh'?'root':protocol==='rdp'?'administrator':'',
   auth:'password'
 },h,{tags:[...h?.tags || []]})
 if(h?.protocol==='serial')draft.address=''
 tagText.value=draft.tags.join(', ')
 editing.value=true
 hostCredentials.begin(h)
}
function persistHostWorkspace(change: () => Workspace, publish?: (saved:Workspace) => void) {
  pendingSaves++
  saving.value = true
  const task = saveQueue.then(async () => {
    if (!loaded.value || loadFailed.value) throw new Error('当前窗口不能保存主机库')
    const next = parseWorkspace(change())
    if (window.termdesk) applyWorkspace(await window.termdesk.save(next,parseWorkspace(workspace.value)))
    else {
      localStorage.setItem('termdesk-preview-v1', JSON.stringify(next))
      workspace.value = next
    }
    saveError.value = ''
    publish?.(next)
  }).finally(() => { saving.value = --pendingSaves > 0 })
  saveQueue = task.catch(() => {})
  return task
}
async function changeLibrary(change: () => Workspace) {
  try {
    await persistHostWorkspace(change)
    return true
  } catch (error) {
    notify(error instanceof Error ? error.message : '主机库保存失败，请重试', 'error')
    return false
  }
}
async function saveConnectionHost(tabId:string,input:Host,credentialId?:string,keys?:HostKeySelection):Promise<Host>{
 if(!loaded.value||loadFailed.value)throw new Error('当前窗口不能保存主机配置')
 const entry=connectionEntries.value.find(value=>value.id===tabId)
 if(!entry)throw new Error('连接已关闭')
 const host:Host={...input,id:entry.host.id,name:input.name.trim()||input.address.trim(),address:input.address.trim(),username:input.username.trim(),port:Number(input.port),tags:[...input.tags],note:input.note.trim()}
 await persistHostWorkspace(()=>{
  if(!connectionEntries.value.some(value=>value.id===tabId))throw new Error('连接已关闭')
  host.id = savedConnectionIds.get(tabId) || (entry.host.id.startsWith('quick-') ? crypto.randomUUID() : entry.host.id)
  if(connectionHostSnapshots.get(tabId)!==JSON.stringify(libraryHost(host.id)))throw new Error('主机已在其他窗口或标签中更改，请重新打开连接页')
  if (host.group && !byGroup.value.has(host.group)) host.group = libraryHost(host.id)?.group || ''
  const hosts=workspace.value.hosts.map(value=>({...value,tags:[...value.tags]})),index=hosts.findIndex(value=>value.id===host.id)
  if(index<0)hosts.push(host);else hosts[index]=host
  return {...workspace.value,hosts}
 },saved=>{if (!connectionEntries.value.some(value=>value.id===tabId)) return;savedConnectionIds.set(tabId,host.id);connectionHostSnapshots.set(tabId,JSON.stringify(saved.hosts.find(h=>h.id===host.id)));entry.host={...host,tags:[...host.tags]}})
 if(credentialId){
  try{
   if(!window.termdesk?.vault)throw new Error('系统凭据库不可用')
   await window.termdesk.vault.bind(host,credentialId,keys?.expected,keys?.alternates)
   const bound=await window.termdesk.vault.forHost(host)
   if(bound?.id!==credentialId||keys&&JSON.stringify(bound.alternates??[])!==JSON.stringify(keys.alternates))throw new Error('所选凭据尚未关联')
   vaultRevision.value++
  }catch{throw new Error('主机已保存，凭据关联未确认，请重试或选择仅连接')}
 }
 return host
}
function switchConnectionProtocol(tabId:string,host:Host){
 const tab=tabs.value.find(tab=>tab.id===tabId)
 if(!tab||host.id!==tab.host.id||host.protocol!=='rdp'||['connecting','verifying','authenticating','connected'].includes(sessionStates[tabId]))return
 try{const target=parseWorkspace({version:1,hosts:[host],groups:host.group?[host.group]:[],theme:'dark',demo:false}).hosts[0];tab.host=target;delete sessionStates[tabId];delete sessionIds[tabId];delete unreadOutput[tabId]}catch{notify('RDP 主机信息无效','error')}
}
function initializedConnectionHost(tabId:string,host:Host) {
 const entry=connectionEntries.value.find(tab=>tab.id===tabId)
 const saved=libraryHost(host.id)
 if (!entry || !saved || saved.address!==host.address || saved.port!==host.port || saved.username!==host.username) return
 savedConnectionIds.set(tabId,saved.id)
 connectionHostSnapshots.set(tabId,JSON.stringify(saved))
 entry.host={...saved,tags:[...saved.tags]}
}
function updateConnectionHost(tabId:string,host:Host){const entry=connectionEntries.value.find(value=>value.id===tabId);if(entry)entry.host={...host,id:savedConnectionIds.get(tabId)||host.id,tags:[...host.tags]}}
async function saveHost() {
  if(hostSaving.value)return
  if(loadFailed.value){notify('当前窗口不能保存主机配置','error');return}
  const serial = draft.protocol==='serial'
  const address = (serial ? serialPath.value : draft.address).trim()
  if(serial && !isSerialPath(address)){notify('请填写有效的串口设备，例如 COM3 或 /dev/cu.usbserial-1234','error');return}
  const host:Host = { ...draft, serial:serial?{...serialSettings.value}:undefined, name:draft.name.trim() || address, address, username:serial?'':draft.username.trim(), port:serial?0:Number(draft.port), tags: tagText.value.split(/[,，]/).map(s => s.trim()).filter(Boolean), note: draft.note.trim() }
  try { parseWorkspace({ ...workspace.value, hosts: [host] }) } catch(error) { notify(serial && error instanceof Error ? error.message : '请填写地址和用户名，端口范围为 1–65535，标签最多 20 个。','error'); return }
  try{hostCredentials.validate(host)}catch(error){notify(error instanceof Error?error.message:'请选择可用凭据','error');return}
  hostSaving.value=true
  let saved=false
  try{
   await persistHostWorkspace(()=>{
    if(editingId.value && editedHostSnapshot!==JSON.stringify(libraryHost(host.id)))throw new Error('主机已在其他窗口更改，请重新打开后编辑')
    const index=workspace.value.hosts.findIndex(item=>item.id===host.id),hosts=workspace.value.hosts.map(item=>({...item,tags:[...item.tags]}))
    if(index<0)hosts.push(host);else hosts[index]=host
    return {...workspace.value,hosts}
   },saved=>{selected.value=host.id;editingId.value=host.id;editedHostSnapshot=JSON.stringify(saved.hosts.find(h=>h.id===host.id))})
   saved=true
   await nextTick()
   if(await hostCredentials.apply(host))vaultRevision.value++
   editing.value=false;notify('主机配置已更新')
  }catch(error){const detail=error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'请稍后重试';notify(saved?`主机已保存，凭据关联未确认：${detail}`:`主机配置保存失败：${detail}`,'error');if(!saved)saveError.value='主机配置保存失败，原配置未更新'}
  finally{hostSaving.value=false}
}
let editedGroupSnapshot:string|undefined
async function saveGroup() {
  const previous = renamingGroup.value
  const name = groupName.value.trim()
  if (!name || name.length > 256) { notify('请输入 1–256 字的分组名称','error'); return }
  const id = previous || crypto.randomUUID()
  const parent = groupParent.value
  if (!await changeLibrary(() => {
    if (previous && editedGroupSnapshot!==JSON.stringify(workspace.value.groups.find(g=>groupId(g)===previous))) throw new Error('分组已在其他窗口更改，请重新打开后编辑')
    if (['all','favorites','未分组'].includes(name) && byGroup.value.get(id)?.name !== name) throw new Error('该名称为系统保留名称')
    const prior = byGroup.value.get(id)
    const next = {id, name, parent, order: prior?.parent === parent ? prior.order : undefined}
    const current = workspace.value
    return {...current, groups: previous ? current.groups.map(g => groupId(g) === id ? next : g) : [...current.groups, next]}
  })) return
  for (const ancestor of byGroup.value.get(id)?.lineage ?? []) expandedGroups.value.add(ancestor)
  groupDialog.value = false
  if (!previous) selectGroup(id)
  groupName.value = ''
  notify(previous ? '分组已更新' : '分组已创建')
}
function groupMenuAction(row: GroupRow, action: string) {
  if (action === 'remove') askRemoveGroup(row.id)
  if (action === 'child') openGroup(row.id)
  if (action === 'rename') {
    editedGroupSnapshot=JSON.stringify(workspace.value.groups.find(g=>groupId(g)===row.id))
    renamingGroup.value = row.id
    groupName.value = row.name
    groupParent.value = row.parent
    groupDialog.value = true
  }
}
let groupDeleteSnapshot=''
function groupContents(name:string){
 const ids=new Set(rows.value.filter(row=>row.lineage.includes(name)).map(row=>row.id))
 return JSON.stringify([workspace.value.groups.filter(g=>ids.has(groupId(g))),workspace.value.hosts.filter(h=>ids.has(h.group)).map(h=>[h.id,h.group])])
}
function askRemoveGroup(name: string) {
  if (!loaded.value || loadFailed.value || !byGroup.value.has(name)) return
  groupDeleteSnapshot=groupContents(name)
  removeGroupHosts.value = false
  removingGroup.value = name
}
async function removeGroup() {
  const name = removingGroup.value
  if (!name || groupRemovalBusy.value || securityState.locked && !securityPreview) return
  const deleteHosts = removeGroupHosts.value
  const hostCount = removalHostCount.value
  groupRemovalBusy.value = true
  try {
    await persistHostWorkspace(() => {
      const current = workspace.value
      if (!byGroup.value.has(name)) throw new Error('分组已不存在')
      if(groupDeleteSnapshot!==groupContents(name))throw new Error('分组内容已更改，请重新确认删除')
      const removed = new Set(rows.value.filter(row => row.lineage.includes(name)).map(row => row.id))
      return {
        ...current,
        groups: current.groups.filter(value => !removed.has(groupId(value))),
        hosts: deleteHosts
          ? current.hosts.filter(host => !removed.has(host.group))
          : current.hosts.map(host => removed.has(host.group) ? { ...host, group: '' } : host),
      }
    })
    if (group.value && !byGroup.value.has(group.value)) selectGroup('')
    if (selected.value && !libraryHost(selected.value)) selected.value = ''
    removingGroup.value = ''
    notify(deleteHosts ? `已删除分组和 ${hostCount} 台主机配置` : '分组已删除')
  } catch(error) {
    notify(error instanceof Error?error.message:'删除分组失败，请重试', 'error')
  } finally {
    groupRemovalBusy.value = false
  }
}
function openGroup(parent = '') { groupParent.value = parent; renamingGroup.value = ''; groupName.value = ''; groupDialog.value = true }
function libraryHost(id:string){return workspace.value.hosts.find(host=>host.id===id)}
function editLibraryHost(id:string){const host=libraryHost(id);if(host){selected.value=id;openHost(host.protocol ?? 'ssh',host)}}
function restoreHostFocus(event:Event){if(!event.defaultPrevented&&!active.value&&page.value==='hosts'&&hostLibraryView.value?.focusHost(selected.value))event.preventDefault()}
function connectLibraryHost(id:string){const host=libraryHost(id);if(host)openTerminal(host)}
async function openLibraryWindow(id:string){const host=libraryHost(id);if(host)await duplicateHostWindow(host)}
async function moveLibraryHost(id: string, target: string) {
  if (!await changeLibrary(() => {
    if (!libraryHost(id)) throw new Error('主机已不存在')
    if (target && !byGroup.value.has(target)) throw new Error('目标分组已不存在')
    return { ...workspace.value, hosts: workspace.value.hosts.map(host => host.id === id ? { ...host, group: target } : host) }
  })) return
  if (!matchesGroup(target) && selected.value === id) selected.value = ''
  notify('已移动到' + (byGroup.value.get(target)?.path || '未分组'))
}
async function copyLibraryHost(id: string, target?: string) {
  if (!await changeLibrary(() => {
    const host = libraryHost(id)
    if (!host) throw new Error('主机已不存在')
    const destination = target ?? host.group
    if (destination && !byGroup.value.has(destination)) throw new Error('目标分组已不存在')
    const names = new Set(workspace.value.hosts.filter(value => value.group === destination).map(value => value.name))
    const base = host.name.slice(0,230)
    let name = target !== undefined && destination !== host.group && !names.has(host.name) ? host.name : base + ' 副本'
    let ordinal = 2
    while (names.has(name)) name = base + ' 副本 ' + ordinal++
    const copy = { ...host, id: (host.id.startsWith('demo-') ? 'demo-' : '') + crypto.randomUUID(), name, group: destination, favorite: false }
    return { ...workspace.value, hosts: [...workspace.value.hosts, copy] }
  })) return
  notify('已复制主机配置' + (target !== undefined ? '到' + (byGroup.value.get(target)?.path || '未分组') : ''))
}
async function copyHostLink(id:string){const host=libraryHost(id);if(!host)return;let command:string;try{command=host.protocol==='serial'?host.address:host.protocol==='rdp'?'rdp://'+encodeURIComponent((host.domain?host.domain+'\\':'')+host.username)+'@'+(host.address.includes(':')?'['+host.address+']':host.address)+':'+host.port:formatSshCommand(host)}catch(error){notify(error instanceof Error?error.message:'主机配置无法生成 SSH 命令','error');return}try{await navigator.clipboard.writeText(command);notify(host.protocol==='serial'?'串口设备名称已复制':host.protocol==='rdp'?'RDP 地址已复制':'SSH 命令已复制')}catch{notify('复制失败，请检查剪贴板权限','error')}}
let hostDeleteSnapshot:string|undefined
function askRemoveHost(id:string){if(!libraryHost(id))return;hostDeleteSnapshot=JSON.stringify(libraryHost(id));removingHostId.value=id;selected.value=id;deleting.value=true}
async function removeHost() {
  const id = removingHostId.value
  if (!await changeLibrary(() => {
    if(hostDeleteSnapshot!==JSON.stringify(libraryHost(id)))throw new Error('主机已更改，请重新确认删除')
    return {...workspace.value,hosts:workspace.value.hosts.filter(host=>host.id!==id)}
  })) return
  if (selected.value === id) selected.value = ''
  deleting.value = false
  removingHostId.value = ''
  notify('已删除本地主机配置，已有连接保持不变')
}
function openTerminal(host: Host, initialCredentialId?: string) { if(connectionEntries.value.length>=32){notify('最多打开 32 个连接，请先关闭不需要的连接','info');return} const tab=createTerminalTab(host,tabs.value);tab.initialCredentialId=initialCredentialId;connectionHostSnapshots.set(tab.id,JSON.stringify(libraryHost(host.id)));tabs.value.push(tab);sftpTab.value=false;activeTab.value=tab.id;return tab.id }
function connectSearch(){
 const target=quickConnection.value
 if(target.kind==='error'){notify(target.message,'error');return}
 if(target.kind==='saved')openTerminal(target.host)
 else if(target.kind==='temporary')openTerminal(temporaryHost(target.target,'quick-'+crypto.randomUUID()))
}
function collectSftpConnections(){const retained=new Set(Object.values(paneConnections));for(const entry of [...sftpConnections.value]){if(retained.has(entry.id))continue;const id=sessionIds[entry.id];if(id&&sessionStates[entry.id]==='connected'&&fileManagerView.value)fileManagerView.value.retireSession(id);else closeSftpConnection(entry.id)}}
async function openOpsPath(tabId:string,path:string,action?:SftpFileTarget['action']){
 const id=sessionIds[tabId]
 if(!id||sessionStates[tabId]!=='connected')return
 navigate('sftp')
 await nextTick()
 if(sessionIds[tabId]!==id||sessionStates[tabId]!=='connected')return
 const directory=action?(path.slice(0,path.lastIndexOf('/'))||'/'):path
 selectSftpSession(id,'right',false,directory,action?{path,action}:undefined)
}
function selectSftpSession(id:string,side:FilePaneId='right',show=true,path?:string,fileTarget?:SftpFileTarget){const target=connectionEntries.value.find(entry=>sessionIds[entry.id]===id&&sessionStates[entry.id]==='connected');if(!target)return;paneConnections[side]=target.id;pendingSftpTabs[side]='';fileManagerView.value?.selectRemote(side,id,path,fileTarget);collectSftpConnections();if(show)navigate('sftp')}
function selectSftpLocal(side:FilePaneId){paneConnections[side]='';pendingSftpTabs[side]='';void fileManagerView.value?.selectLocal(side);collectSftpConnections()}
function clearSftpTarget(side:FilePaneId){paneConnections[side]='';pendingSftpTabs[side]='';fileManagerView.value?.prepareConnection(side);collectSftpConnections()}
function completeSftpConnection(id:string){if(sessionStates[id]!=='connected'||!sessionIds[id])return;for(const side of filePaneIds)if(pendingSftpTabs[side]===id&&paneConnections[side]===id)selectSftpSession(sessionIds[id],side,false)}
function connectSftpHost(hostId:string,side:FilePaneId='right'){
 const host=workspace.value.hosts.find(value=>value.id===hostId);if(!host || host.protocol==='serial')return
 if(host.protocol==='rdp'){
  // Prefer a live connection, then an existing tab that can authenticate or reconnect.
  const matches=tabs.value.filter(t=>t.host.id===host.id&&t.host.protocol==='rdp'&&t.host.address===host.address&&t.host.port===host.port&&t.host.username===host.username&&t.host.domain===host.domain)
  const existing=matches.reverse().find(t=>sessionStates[t.id]==='connected')||matches[0]
  const id=existing?.id||openTerminal(host)
  if(!id)return
  for(const other of filePaneIds)if(other!==side&&paneRdp.value[other])clearSftpTarget(other)
  clearSftpTarget(side)
  paneConnections[side]=id
  navigate('sftp')
  return
 }
 const current=connectionEntries.value.find(entry=>entry.id===paneConnections[side]&&entry.host.id===hostId&&sessionStates[entry.id]==='connected'&&sessionIds[entry.id])
 if(current){selectSftpSession(sessionIds[current.id],side);return}
 const existing=sftpConnections.value.find(entry=>entry.id===paneConnections[side]&&entry.host.id===hostId&&entry.owner===side)
 paneConnections[side]=existing?.id||'';pendingSftpTabs[side]=existing?.id||''
 fileManagerView.value?.prepareConnection(side);collectSftpConnections()
 let target=existing?.id
 if(!target){if(connectionEntries.value.length>=32){notify('最多打开 32 个连接，请先关闭不需要的连接','info');return}const entry={id:crypto.randomUUID(),host:{...host,tags:[...host.tags]},owner:side};sftpConnections.value.push(entry);target=entry.id}
 paneConnections[side]=target;pendingSftpTabs[side]=target;navigate('sftp');completeSftpConnection(target)
 const id=target;void nextTick(()=>{if(pendingSftpTabs[side]===id&&page.value==='sftp'&&!activeTab.value)connectionViews.get(id)?.showSftpConnection()})
}
function closeSftpConnection(id:string){for(const side of filePaneIds)if(paneConnections[side]===id){paneConnections[side]='';pendingSftpTabs[side]='';fileManagerView.value?.prepareConnection(side)}sftpConnections.value=sftpConnections.value.filter(entry=>entry.id!==id);savedConnectionIds.delete(id);delete sessionStates[id];delete sessionIds[id];delete unreadOutput[id]}
function releaseFileSession(sessionId:string){const entry=sftpConnections.value.find(value=>sessionIds[value.id]===sessionId);if(entry&&!Object.values(paneConnections).includes(entry.id))closeSftpConnection(entry.id)}
function closeConnection(id:string){if(sftpConnections.value.some(entry=>entry.id===id))closeSftpConnection(id);else void closeTab(id)}
function closeTab(id: string) { stopSplitResize();for(const side of filePaneIds)if(paneConnections[side]===id){paneConnections[side]='';pendingSftpTabs[side]=''};if(renamingTab.value===id)renamingTab.value='';if(tabMenuId.value===id)tabMenuId.value='';const group=splitGroups.value.find(value=>value.tabs.includes(id)),index=group?.tabs.indexOf(id)??-1,peer=group?.tabs[index+1]||group?.tabs[index-1];activeTab.value=activeTab.value===id&&peer?peer:activeTabAfterClose(topTabs.value,id,activeTab.value);if(group){group.tabs.splice(index,1);group.weights.splice(index,1);const total=group.weights.reduce((sum,value)=>sum+value,0);if(total)group.weights=group.weights.map(value=>value/total);if(group.tabs.length<2)splitGroups.value=splitGroups.value.filter(value=>value!==group)}tabs.value=tabs.value.filter(t=>t.id!==id);connectionHostSnapshots.delete(id);savedConnectionIds.delete(id);delete sessionStates[id];delete sessionIds[id];delete unreadOutput[id];void nextTick(()=>connectionViews.get(activeTab.value)?.focusTerminal()) }
</script>

<template>
<div class="desktop" :class="{ 'has-session': active }">
  <div v-if="!loaded" class="loading-overlay" role="status">正在载入本地工作空间…</div>
  <header class="unified-titlebar">
    <div class="top-tab-actions sidebar-toggle-slot">
      <button v-if="hasLibrarySidebar" type="button" class="button ghost icon"
        aria-controls="library-sidebar" :aria-expanded="sidebarExpanded" :aria-label="sidebarLabel" :title="sidebarLabel"
        @click="sidebarOpen[sidebarScope] = !sidebarExpanded">
        <PanelLeftClose v-if="sidebarExpanded" aria-hidden="true"/><PanelLeftOpen v-else aria-hidden="true"/>
      </button>
      <button v-else type="button" class="button ghost icon" disabled
        aria-label="收起侧边栏" :title="active ? '连接标签不提供侧边栏' : 'SFTP 页面不提供侧边栏'">
        <PanelLeftClose aria-hidden="true"/>
      </button>
    </div>
    <div class="top-fixed-tabs" role="tablist" aria-label="工作区入口">
      <button class="top-tab library-tab" :class="{selected:!activeTab&&page!=='sftp'}" role="tab" :aria-selected="!activeTab&&page!=='sftp'" @click="returnToLibrary"><Server/>主机库</button>
      <button class="top-tab library-tab" :class="{selected:!activeTab&&page==='sftp'}" role="tab" :aria-selected="!activeTab&&page==='sftp'" @click="navigate('sftp')"><FolderSync/>SFTP</button>
    </div>
    <span v-if="topTabs.length" class="top-tab-divider"/>
    <div class="top-tabs" :class="{'many-tabs':topTabs.length>4,'sorting-tabs':draggedTab}" role="tablist" aria-label="连接标签" @dragover="overTabStrip" @drop="dropTab" @dragleave="leaveTabStrip($event)">
      <template v-for="tab in topTabs" :key="tab.id">
      <div v-if="'team' in tab" class="top-session-tab team-session" :data-tab-id="tab.id"
           :draggable="topTabs.length>1" @dragstart="startTabDrag($event,tab.id)" @dragend="resetTabDrag"
           :style="{order:previewTabOrder?.get(tab.id)}"
           :class="{'tab-placeholder':tabDrop&&draggedTab===tab.id,selected:activeTab===tab.id,online:tab.connected,unread:unreadOutput[tab.id]}">
        <button class="top-session-close" aria-label="关闭团队终端" :title="'关闭 '+tab.label" @click="closeTeamTab(tab)"><X/></button>
        <button class="top-session-name" role="tab" :aria-selected="activeTab===tab.id"
                aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight" @keydown.alt.shift.left.prevent="shiftTab($event,tab.id,-1)" @keydown.alt.shift.right.prevent="shiftTab($event,tab.id,1)"
                :aria-label="'团队 · '+tab.label+(unreadOutput[tab.id]?'，有新输出':'')" :title="'团队 · '+tab.label+(tab.connected?' · 已连接':' · 未连接')"
                @click="activateTab(tab.id)">
          <span class="system-icon"><Terminal aria-hidden="true"/></span><span>{{tab.name}}</span>
        </button>
        <span class="team-source" aria-hidden="true">团队</span>
      </div>
      <DropdownMenu v-else context appearance="tabs" :items="tabMenuItems(tab)" @select="onTabMenu(tab.id,$event)" @open-change="menuOpen(tab.id,$event)" @close-auto-focus="afterTabMenu" @interact-outside="tabMenuOutside=true"><div class="top-session-tab" :data-tab-id="tab.id"
        :draggable="topTabs.length > 1 && renamingTab !== tab.id" @dragstart="startTabDrag($event,tab.id)" @dragend="resetTabDrag"
        :style="{ order: previewTabOrder?.get(tab.id) }"
        :class="{'tab-placeholder':tabDrop && draggedTab===tab.id,selected:activeTab===tab.id,online:sessionStates[tab.id]==='connected',failed:sessionStates[tab.id]==='error',unread:unreadOutput[tab.id],'context-open':tabMenuId===tab.id}">
        <button class="top-session-close" draggable="true" @dragstart.stop.prevent :aria-label="`关闭 ${terminalTabName(tab)} 标签`" @click="closeConnection(tab.id)"><X/></button>
        <div v-if="renamingTab===tab.id" class="top-session-editor"><HostSystemIcon :host="tab.host" :tags="tab.host.tags"/><input :ref="setRenameInput" v-model="renameDraft" class="top-session-title-input" aria-label="标签名称" maxlength="128" @pointerdown.stop @click.stop @keydown.stop @keydown.enter.prevent="finishRename(tab.id,true)" @keydown.escape.prevent="cancelRename" @blur="finishRename(tab.id)" autocorrect="off" autocapitalize="off" spellcheck="false"/><span v-if="terminalTabNumber(tab)!==undefined">({{terminalTabNumber(tab)}})</span></div>
        <button v-else class="top-session-name" aria-keyshortcuts="Alt+Shift+ArrowLeft Alt+Shift+ArrowRight" @keydown.alt.shift.left.prevent="shiftTab($event,tab.id,-1)" @keydown.alt.shift.right.prevent="shiftTab($event,tab.id,1)" role="tab" :aria-selected="activeTab===tab.id" :aria-label="terminalTabName(tab)+(unreadOutput[tab.id]?'，有新输出':'')" :title="`${terminalTabName(tab)} · ${tab.host.address} · ${sessionStates[tab.id]==='connected'?'已连接':sessionStates[tab.id]==='error'?'连接失败':'未连接'}${unreadOutput[tab.id]?' · 有新输出':''}`" @click="activateTab(tab.id)"><HostSystemIcon :host="tab.host" :tags="tab.host.tags"/><span>{{terminalTabName(tab)}}</span><Rows2 v-if="splitGroups.some(group=>group.tabs.includes(tab.id))" class="top-split-icon" aria-label="分屏终端"/></button>
        <button v-if="activeTab===tab.id" class="top-session-status-button" draggable="true" @dragstart.stop.prevent :aria-label="`查看 ${terminalTabName(tab)} 连接日志`" title="查看连接详情与日志" @click="connectionViews.get(tab.id)?.showConnectionDetails()"><Terminal class="top-session-status" aria-hidden="true"/></button>
      </div></DropdownMenu>
      </template>
    </div>
    <div v-if="topTabs.length" class="top-tab-actions"><Button variant="ghost" size="icon" aria-label="搜索连接标签" :title="isMac?'搜索连接标签 · '+shortcutLabel('J'):'搜索连接标签'" @click="openTabSearch"><Ellipsis/></Button></div>
    <div v-if="isDesktop" class="top-tab-actions"><Button variant="ghost" size="icon" aria-label="新建工作区窗口" :title="`新建工作区窗口 · ${shortcutLabel('N')}`" @click="newWorkspaceWindow"><PanelsTopLeft/></Button></div>
    <div v-if="securityState.otherTask" class="top-tab-actions"><Button variant="ghost" size="sm" title="前往正在操作的窗口" @click="focusSecurityWindow">另一窗口正在{{taskLabels[securityState.otherTask]}} · 前往</Button></div>
    <div id="terminal-title-actions" class="terminal-title-actions"/>
    <div class="top-tab-actions"><Button variant="ghost" size="icon" aria-label="锁定工作区" :aria-keyshortcuts="`${isMac?'Meta':'Control'}+Shift+L`" :title="securityPreview ? '锁定仅在桌面版提供' : `锁定工作区 · ${lockShortcutLabel}`" :disabled="!canLock" @click="lockWorkspace"><LockKeyhole aria-hidden="true"/></Button></div>
  </header>
  <div class="app-shell">
    <ResizableSidebar v-if="hasLibrarySidebar" id="library-sidebar" :collapsed="!sidebarExpanded">
      <nav aria-label="主导航">
        <button :class="{ active: page === 'hosts' }" @click="navigate('hosts')"><Server />主机<span class="count">{{ workspace.hosts.length }}</span></button>
        <button :class="{ active: page === 'keys' }" @click="navigate('keys')"><KeyRound />密钥管理</button>
        <button v-if="isDesktop" :class="{active:page==='team'}" @click="enterTeamWorkspace"><UsersRound/>团队工作区</button>
        <button :class="{active:page==='vmrack'}" @click="navigate('vmrack')"><Cloud/>VMRack 服务器</button>
        <button :class="{active:page==='firewall-templates'}" @click="navigate('firewall-templates')"><ShieldCheck/>防火墙模板</button>
        <button :class="{active:page==='database'}" @click="navigate('database')"><Database/>数据库</button>
        <button :class="{active:page==='api'}" @click="navigate('api')"><Send/>API 调试</button>
        <button :class="{active:page==='tools'}" @click="navigate('tools')"><Wrench/>工具集</button>
      </nav>
      <div class="sidebar-bottom"><button @click="navigate('settings')"><Settings2 />设置<span class="shortcut">{{shortcutLabel(',')}}</span></button></div>
    </ResizableSidebar>
    <main>

      <div v-show="active&&!activeTeam" ref="terminalStage" class="terminal-stage" :class="{'has-splits':visibleTabIds.length>1}">
       <section v-for="tab in tabs" v-show="visibleTabIds.includes(tab.id)" :id="'terminal-pane-'+tab.id" :key="tab.id" class="terminal-pane" :class="{focused:activeTab===tab.id}" :style="paneStyle(tab.id)" :aria-label="terminalTabName(tab)">
        <header v-if="visibleTabIds.includes(tab.id)&&visibleTabIds.length>1" class="terminal-pane-header"><button class="terminal-pane-title" @click="activateTab(tab.id)">{{terminalTabName(tab)}}</button><Button variant="ghost" size="icon-sm" :aria-label="'将 '+terminalTabName(tab)+' 恢复为单终端视图'" title="恢复单终端视图" @click="singleTerminal(tab.id)"><Square/></Button><Button variant="ghost" size="icon-sm" :aria-label="'关闭 '+terminalTabName(tab)" title="关闭此终端" @click="closeConnection(tab.id)"><X/></Button></header>
        <SerialConnectionView v-if="tab.host.protocol==='serial'" :ref="view=>setConnectionView(tab.id,view)" :host="tab.host" :active="!securityState.locked&&activeTab===tab.id" @state="recordState(tab.id,$event)" @output="recordOutput(tab.id)"/>
        <RdpConnectionView v-else-if="tab.host.protocol==='rdp'" :setup-target="rdpSetupTarget(tab.id)" :save-connection="!loadFailed?((host,credentialId)=>saveConnectionHost(tab.id,host,credentialId)):undefined" :ref="view=>setConnectionView(tab.id,view)" :host="tab.host" :active="!securityState.locked&&activeTab===tab.id" :visible="!securityState.locked&&!rdpObstructed&&activeTab===tab.id" @session="recordRdpSession(tab.id,$event)" @state="recordState(tab.id,$event)" @close="closeConnection(tab.id)"/><ConnectionView v-else :firewall-templates="workspace.firewallTemplates??[]" @directory="openOpsPath(tab.id,$event)" @file="openOpsPath(tab.id,$event,'select')" @config-file="openOpsPath(tab.id,$event,'preview')" :initial-credential-id="tab.initialCredentialId" @open-account="openTerminal" @initialized="initializedConnectionHost(tab.id,$event)" :ref="view=>setConnectionView(tab.id,view)" :host="tab.host" :active="!securityState.locked&&activeTab===tab.id" :visible="!securityState.locked&&visibleTabIds.includes(tab.id)" :vault-revision="vaultRevision" :groups="rows" :save-connection="!loadFailed?((host,credentialId,keys)=>saveConnectionHost(tab.id,host,credentialId,keys)):undefined" @protocol="switchConnectionProtocol(tab.id,$event)" @host="updateConnectionHost(tab.id,$event)" @focus="focusPane(tab.id)" @session="recordSession(tab.id,$event)" @output="recordOutput(tab.id)" @state="recordState(tab.id,$event)" @close="closeConnection(tab.id)"/>
       </section>
       <div v-for="(id,index) in visibleTabIds.slice(0,-1)" :key="'separator-'+id" class="terminal-split-separator" :style="{top:separatorTop(index)}" role="separator" aria-orientation="horizontal" :aria-label="'调整第 '+(index+1)+' 与 '+(index+2)+' 个终端高度'" :aria-controls="'terminal-pane-'+id+' terminal-pane-'+visibleTabIds[index+1]" :aria-valuenow="Math.round((activeSplit?.weights[index]||0)*100)" aria-valuemin="0" aria-valuemax="100" tabindex="0" @pointerdown="startSplitResize($event,index)" @keydown="splitKey($event,index)"/>
      </div>
      <div v-show="false" class="sftp-connection-owners"><ConnectionView v-for="entry in sftpConnections" :key="entry.id" :ref="view=>setConnectionView(entry.id,view)" :host="entry.host" sftp-only :active="false" :visible="!securityState.locked&&pendingSftpTabs[entry.owner]===entry.id&&page==='sftp'&&!activeTab" :connection-target="pendingSftpTabs[entry.owner]===entry.id?sftpConnectionTargets[entry.owner]||undefined:undefined" :vault-revision="vaultRevision" :groups="rows" @host="updateConnectionHost(entry.id,$event)" @session="recordSession(entry.id,$event)" @state="recordState(entry.id,$event)" @close="closeConnection(entry.id)"/></div>
      <KeepAlive v-if="!securityState.locked">
        <TeamWorkspace v-if="activeTeam||(!active&&page==='team')" :terminal-id="activeTeam?.id"
          @terminals="syncTeamTabs" @activate="activateTab" @hosts="navigate('team')" @output="recordOutput"/>
      </KeepAlive>
      <KeepAlive v-if="!securityState.locked">
        <VmrackServers v-if="!active && page==='vmrack'" :hosts="workspace.hosts" :groups="hostGroupOptions" :commit="importPlatformServers" :readonly="loadFailed"/>
      </KeepAlive>
      <KeepAlive v-if="!securityState.locked">
        <DatabaseManager v-if="!active && page==='database'"/>
      </KeepAlive>
      <KeepAlive v-if="!securityState.locked" :key="securityState.lockEpoch">
        <ApiManager v-if="!active && page==='api'"/>
      </KeepAlive>
      <template v-if="!active && page === 'hosts'">
        <div class="library-controls">
          <HostSearchConnect ref="hostSearch" v-model="query" :can-connect="Boolean(query.trim())" @connect="connectSearch"/>
          <div class="library-actions host-library-actions" role="group" aria-label="新增连接和分组">
            <Button v-for="item in createHostDialogs" :key="item.value" :disabled="loadFailed" aria-haspopup="dialog" @click="openHost(item.value)"><Plus aria-hidden="true"/>{{ item.title }}</Button>
            <Button :disabled="loadFailed" aria-haspopup="dialog" @click="openGroup()"><Plus aria-hidden="true"/>新建分组</Button>
          </div>
        </div>
        <div class="hosts-body">
          <section class="library-groups" aria-label="主机分组区">
            <div class="section-caption" :class="{'group-root-drop':groupDrop?.target===''}"
              @dragover="overGroup($event,'')" @dragleave="leaveGroup($event,'')" @drop="dropGroup($event,'')">
              <h2>{{ draggedGroup ? '拖到此处移至顶级' : '主机分组' }}</h2>
            </div>
            <nav ref="groupNav" aria-label="主机分组">
              <div class="host-group-row">
                <button class="group-select" :class="{selected: !group}" :aria-current="!group ? 'true' : undefined" @click="selectGroup('')">
                  <Folder/><span class="group-text">未分组</span><span class="count">{{ groupCounts.get('') || 0 }}</span>
                </button>
              </div>
              <div v-for="row in visibleGroups" :key="row.id" class="host-group-row"
                :class="{'group-child':row.parent,'group-dragging':draggedGroup===row.id}" :data-drop="groupDrop?.target===row.id ? groupDrop.placement : undefined"
                @dragover="overGroup($event,row.id)" @dragleave="leaveGroup($event,row.id)" @drop="dropGroup($event,row.id)"
                :style="{'--group-indent':(row.lineage.length-1)*12+'px'}">
                <DropdownMenu context appearance="hosts"
                  :items="[{id:'child',label:'新建子分组',icon:Plus,disabled:loadFailed || row.lineage.length >= MAX_GROUP_DEPTH,reason:'分组最多支持五级'}, {id:'rename',label:'编辑分组',icon:Pencil,disabled:loadFailed}, {id:'remove',label:'删除分组',icon:Trash2,danger:true,separatorBefore:true,disabled:loadFailed}]"
                  @select="groupMenuAction(row,$event)" @close-auto-focus="event => { if (groupDialog || removingGroup) event.preventDefault() }">
                  <button class="group-select" :draggable="canDragGroup" @dragstart="startGroupDrag($event,row.id)" @dragend="resetGroupDrag"
                    :class="{ selected: group === row.id }" :aria-current="group === row.id ? 'true' : undefined"
                    :aria-expanded="branches.has(row.id) ? expandedGroups.has(row.id) : undefined"
                    :title="row.path" aria-haspopup="menu" aria-keyshortcuts="Shift+F10" @click="selectGroup(row.id)">
                    <Folder/><span class="group-text">{{ row.name }}</span><span class="count">{{ groupCounts.get(row.id) || 0 }}</span>
                    <ChevronRight v-if="branches.has(row.id)" class="group-chevron" aria-hidden="true"/>
                  </button>
                </DropdownMenu>
              </div>
            </nav>
          </section>
          <HostLibrary ref="hostLibraryView" :yubi-key-hosts="yubiKeyHosts" :searching="Boolean(query.trim())" @clear-search="hostSearch?.clear()" :hosts="filtered" :groups="rows" :selected="selected" :connected-host-ids="[...connectedHosts]" :can-open-window="isDesktop" :readonly="loadFailed" @select="selected=$event" @connect="connectLibraryHost" @new-window="openLibraryWindow" @sftp="connectSftpHost" @edit="editLibraryHost" @move="moveLibraryHost" @copy="copyLibraryHost" @duplicate="copyLibraryHost($event)" @copy-link="copyHostLink" @remove="askRemoveHost"/>
        </div>
      </template>
      <KeepAlive v-if="!securityState.locked && (libraryPage==='keys' || libraryPage==='firewall-templates')" :key="libraryPage">
        <FirewallTemplates v-if="!active && page==='firewall-templates'" :templates="workspace.firewallTemplates??[]" :commit="commitFirewallTemplate"/>
        <VaultManager v-else-if="!active && page==='keys'" v-model:received-keys="receivedPublicKeys" :hosts="workspace.hosts" :revision="vaultRevision" @change="vaultRevision++"/>
      </KeepAlive>

      <ToolsPreview v-else-if="!active && !securityState.locked && page==='tools'"/>

      <section v-else-if="!active && page==='settings'" class="secondary-page settings-page"><h1>设置</h1><SecuritySettings/><AppearanceSettings/><div class="setting-card"><div><h2>关于 TermDesk</h2><p>{{ appVersion }} · SSH、SFTP、RDP、串口与加密凭据库。</p></div><Terminal /></div></section>
      <FileManager ref="fileManagerView" @prepare-plugin="prepareWindowsPlugin" v-show="!active && page==='sftp'" :active="!securityState.locked&&!active&&page==='sftp'" :sessions="fileSessions" :hosts="fileHosts" :rdp-panes="paneRdp" :groups="rows" :connecting="sftpConnecting" @connection-target="setSftpConnectionTarget" @release-session="releaseFileSession" @select-session="selectSftpSession" @local="selectSftpLocal" @close-target="clearSftpTarget" @connect-host="connectSftpHost"/>
    </main>
  </div>
  <Tips :status="workspaceTip"/>
  <Dialog v-model:open="tabSearchOpen" title="切换连接" ><div class="tab-jump" @keydown.down.prevent="moveTabChoice(1)" @keydown.up.prevent="moveTabChoice(-1)" @keydown.enter.prevent="tabResults[tabChoice]&&jumpTab(tabResults[tabChoice]!.id)"><div class="tab-jump-search"><Search/><Input v-model="tabQuery" label="搜索连接标签" placeholder="搜索名称、地址或用户名…" maxlength="256"/></div><div class="tab-jump-results"><button v-for="(item,i) in tabResults" :key="item.id" class="tab-jump-row" :class="{highlighted:tabChoice===i}" :aria-label="`切换到 ${item.name}`" @mouseenter="tabChoice=i" @click="jumpTab(item.id)"><FolderSync v-if="item.id==='sftp'"/><Server v-else-if="item.id==='library'"/><span v-else class="status-dot" :class="{online:sessionStates[item.id]==='connected'}"/><span><strong>{{item.name}}</strong><small>{{item.detail}}</small></span><Check v-if="activeTab===item.id||!activeTab&&(item.id==='sftp'?page==='sftp':item.id==='library'&&page!=='sftp')"/></button><p v-if="!tabResults.length" class="terminal-tool-hint">没有匹配的已打开标签</p></div></div></Dialog>
  <Dialog v-for="dialog in hostDialogs" :key="dialog.value"
    :open="editing && hostDialogMode === dialog.value && !preparingHostEdit" @update:open="editing = $event"
    wide :title="dialog.title" :busy="hostSaving" @close-auto-focus="restoreHostFocus">
    <form :id="'host-form-'+dialog.value" class="host-form" @submit.prevent="saveHost"><fieldset :disabled="hostSaving" style="display:contents"><label>主机名称<Input v-model="draft.name" label="主机名称" :placeholder="draft.protocol==='serial'?'例如：调试串口':draft.protocol==='rdp'?'例如：win-server-01':'例如：api-server-01'" maxlength="256"/></label><div v-if="dialog.value==='edit' || draft.protocol!=='serial'" class="form-row" :class="{'host-endpoint-row':dialog.value==='edit' && draft.protocol!=='serial', 'host-create-endpoint':dialog.value!=='edit'}"><template v-if="draft.protocol!=='serial'"><label>主机地址 <span>*</span><Input v-model="draft.address" label="主机地址" placeholder="IP 地址或域名" required maxlength="256"/></label><label>端口 <span>*</span><input v-model="draft.port" class="input" aria-label="端口" type="number" min="1" max="65535" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label></template><label v-if="dialog.value==='edit'">协议<Select :model-value="draft.protocol||'ssh'" :options="[...createHostDialogs]" label="连接协议" @update:model-value="setProtocol"/></label></div>
    <SerialHostFields v-if="draft.protocol==='serial'" v-model:path="serialPath" v-model:settings="serialSettings"/>
    <template v-else>
    <div class="form-row host-manual-credentials">
      <label>用户名 <span>*</span><Input v-model="draft.username" label="用户名" required maxlength="256" :readonly="Boolean(hostCredentials.choice.value)"/></label>
      <label v-if="draft.protocol!=='rdp'">认证方式<Select :model-value="hostCredentials.method.value" :options="hostAuthOptions" label="认证方式" :disabled="hostSaving" @update:model-value="hostCredentials.setMethod"/></label>
      <label v-if="draft.protocol==='rdp'">域<Input :model-value="draft.domain||''" @update:model-value="draft.domain=$event" label="RDP 域" placeholder="默认域" maxlength="256" autocomplete="off"/></label>
    </div>
    <HostCredentialPicker :key="hostCredentials.method.value" :items="hostCredentials.matchingItems.value" :model-value="hostCredentials.choice.value" :loading="hostCredentials.loading.value" :available="hostCredentials.available.value" :error="hostCredentials.error.value" :alternates="hostCredentials.method.value==='fido'?hostCredentials.alternates.value:undefined" :disabled="hostSaving||draft.id.startsWith('demo-')" @update:model-value="hostCredentials.choose" @retry="hostCredentials.refresh"/>
    </template><label>分组<Select v-model="draft.group" :options="hostGroupOptions" label="分组" :disabled="hostSaving"/></label><label>标签<Input v-model="tagText" label="标签" placeholder="用逗号分隔，例如：API, Ubuntu"/></label><label>备注<textarea v-model="draft.note" class="input" rows="3" maxlength="4000" placeholder="记录这台主机的用途…" autocorrect="off" autocapitalize="off" spellcheck="false"/></label></fieldset></form><template #footer><Button :disabled="hostSaving" @click="editing = false">取消</Button><Button variant="primary" type="submit" :form="'host-form-'+dialog.value" :disabled="hostSaving||hostCredentials.loading.value">{{hostSaving?'保存中…':'保存主机'}}</Button></template></Dialog>
  <Dialog v-model:open="groupDialog"  :busy="saving" :title="renamingGroup ? '编辑分组' : '新建分组'"><form id="group-form" class="host-form" @submit.prevent="saveGroup"><label>上级分组<Select v-model="groupParent" :options="parentOptions" label="上级分组"/></label><label>分组名称<Input v-model="groupName" label="分组名称" placeholder="例如：生产环境" required maxlength="256"/></label></form><template #footer><Button :disabled="saving" @click="groupDialog = false">取消</Button><Button variant="primary" :disabled="saving" type="submit" form="group-form">{{ renamingGroup ? '保存' : '创建分组' }}</Button></template></Dialog>
  <Dialog :open="Boolean(removingGroup)" title="删除分组" :busy="groupRemovalBusy" @update:open="open => { if (!open) removingGroup = '' }">
    <p>确定删除「{{ byGroup.get(removingGroup)?.path }}」{{ branches.has(removingGroup) ? '及其所有子分组' : '' }}吗？</p>
    <template v-if="removalHostCount">
      <label class="group-removal-option">
        <input v-model="removeGroupHosts" type="checkbox" :disabled="groupRemovalBusy"/>
        同时删除组内全部 {{ removalHostCount }} 台主机配置
      </label>
      <p class="form-hint">{{ removeGroupHosts ? '已有连接和凭据会保留。' : '主机将移到“未分组”。' }}</p>
    </template>
    <template #footer><Button :disabled="groupRemovalBusy" @click="removingGroup = ''">取消</Button><Button variant="destructive" :disabled="groupRemovalBusy" @click="removeGroup">{{ removeGroupHosts ? '删除分组和主机配置' : '删除分组' }}</Button></template>
  </Dialog>
  <Dialog v-model:open="deleting" :busy="saving" title="删除主机配置" @close-auto-focus="restoreHostFocus"><p>确定删除「{{ removingHost?.name }}」吗？已有终端和凭据会保留。</p><template #footer><Button :disabled="saving" @click="deleting = false">取消</Button><Button variant="destructive" :disabled="saving" @click="removeHost">删除配置</Button></template></Dialog>
</div>
</template>

<style scoped>
/* Keep the tabs in place when switching to a full-width session or SFTP. */
.sidebar-toggle-slot { width: 32px; margin-right: 3px; }
.sidebar-toggle-slot > .button { width: 32px; height: 32px; border-radius: 8px; color: var(--muted-foreground); }
.sidebar-toggle-slot > .button[aria-expanded="true"] { background: var(--primary-soft); color: var(--primary); }
.sidebar-toggle-slot svg { width: 20px; height: 20px; }
.group-removal-option { display: flex; align-items: center; gap: 8px; margin: 14px 0 6px; }
.group-removal-option input { margin: 0; accent-color: var(--primary); }
</style>
