<script setup lang="ts">
import type { SftpFileTarget } from '../../../shared/sftpWorkspace'
import type { GroupRow } from '../../../shared/hostGroups'
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Folder, HardDrive, Monitor, Server, ChevronDown } from '@lucide/vue'
import type { RdpListing } from '../../../shared/rdp'
import type { FileItem, Listing, LocalFolder } from '../../../shared/files'
import type { FileEndpoint, FilePaneId, FileSession, RdpFilePane } from '../../../shared/sftpWorkspace'
import type { SessionState } from '../../../shared/ssh'
import type { Host } from '../../../shared/model'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Dialog from './ui/Dialog.vue'
import ConnectionProgress from './ConnectionProgress.vue'
import RemoteDirectoryView from './RemoteDirectoryView.vue'
import SftpHostPicker from './SftpHostPicker.vue'

const props=withDefaults(defineProps<{side:FilePaneId;rdp?:RdpFilePane;rdpCopying?:boolean;defaultLocal?:boolean;active:boolean;sessions:FileSession[];hosts:Host[];groups:GroupRow[];connecting:boolean;canTransfer:boolean;transferDestination:string;transferReason?:string;dropActive?:boolean;dropDirectory?:string|null;canDrag?:boolean;nativeDrag?:boolean}>(),{defaultLocal:false,transferReason:'',dropActive:false,dropDirectory:null,canDrag:false,nativeDrag:false})
const emit=defineEmits<{preparePlugin:[session:string];connectHost:[hostId:string];selectSession:[sessionId:string];local:[];closeTarget:[];connectionTarget:[element:HTMLElement|null];endpoint:[value:FileEndpoint];retireSession:[sessionId:string];transfer:[items:FileItem[]];dragStart:[event:DragEvent,items:FileItem[]];nativeDragStart:[event:PointerEvent,items:FileItem[]];dragEnd:[];dragOver:[event:DragEvent,directory:string|null];dragLeave:[event:DragEvent];drop:[event:DragEvent,directory:string|null]}>()
const api=window.termdesk?.files
const mode=ref<'empty'|'local'|'remote'>(props.defaultLocal?'local':'empty')
const root=ref<LocalFolder|null>(null),local=ref<Listing>({path:'',items:[]}),remote=ref<Listing>({path:'',items:[]}),session=ref('')
const paneElement=ref<HTMLElement>(),connectionStage=ref<HTMLElement>(),hostPicker=ref(false)
const localBusy=ref(false),defaultLocalBusy=ref(false),remoteBusy=ref(false),mutating=ref(false),error=ref(''),notice=ref('')
const remoteState=ref<SessionState>('idle'),remoteMessage=ref(''),remoteLogs=ref<string[]>([])
const localPaths=ref<string[]>([]),localCursor=ref(-1),remotePaths=ref<string[]>([]),remoteCursor=ref(-1)
const dialog=ref(false),action=ref<'mkdir'|'rename'>('mkdir'),name=ref(''),remoteSelected=ref('')
const permissionsDialog=ref(false),permissionsMode=ref(''),permissionItems=ref<FileItem[]>([])
let disposed=false,localVersion=0,remoteVersion=0,localSelectionRevision=0,mutationRevision=0,connectionRevision=0,localLoaded=false
const selectedSession=computed(()=>props.sessions.find(value=>value.id===session.value))
const remoteHost=computed(()=>({id:selectedSession.value?.hostId,name:selectedSession.value?.name||'远程主机',address:selectedSession.value?.address||'',port:selectedSession.value?.port||22,tags:selectedSession.value?.tags||[]}))
const pickerVisible=computed(()=>hostPicker.value)
const nameFormId=computed(()=>'sftp-name-form-'+props.side),permissionsFormId=computed(()=>'sftp-permissions-form-'+props.side)
const rdpListing=ref<RdpListing|null>(null),rdpHistory=ref<string[]>([]),rdpCursor=ref(-1)
const pluginUnresponsive=ref(false)
const pluginSetup=ref(false),pluginTransfer=ref<'idle'|'sending'|'offered'|'failed'>('idle')
let pluginAttempt=0
const pendingRdpPath=ref(''),rdpLoading=computed(()=>!!pendingRdpPath.value),rdpError=ref('')
const recentRdpListings=new Map<string,RdpListing>()
let rdpRevision=0
function rememberRdpListing(listing:RdpListing){
 recentRdpListings.delete(listing.path)
 recentRdpListings.set(listing.path,listing)
 let count=0
 for(const entry of recentRdpListings.values())count+=entry.items.length
 for(const [path,entry] of recentRdpListings){
  if(recentRdpListings.size<=8&&count<=50000)break
  count-=entry.items.length
  recentRdpListings.delete(path)
 }
}
function displayRdpListing(listing:RdpListing,index?:number){
 rdpListing.value=listing
 if(index!==undefined)rdpCursor.value=index
 else if(rdpHistory.value[rdpCursor.value]!==listing.path){
  rdpHistory.value=[...rdpHistory.value.slice(0,rdpCursor.value+1),listing.path]
  rdpCursor.value=rdpHistory.value.length-1
 }
}
async function loadRdp(path:string,index?:number){
 const id=props.rdp?.session,bridge=window.termdesk?.rdp
 if(!id||!bridge||!props.active||pendingRdpPath.value===path)return
 const revision=++rdpRevision
 pendingRdpPath.value=path;rdpError.value=''
 const cached=recentRdpListings.get(path)
 if(cached)displayRdpListing(cached,index)
 else if(rdpListing.value)displayRdpListing({...rdpListing.value,path,items:[]},index)
 try{
  const result=await bridge.fileList({id,path,probe:!rdpListing.value&&path==='/'},preview=>{
   if(revision!==rdpRevision||id!==props.rdp?.session||cached)return
   // Commit the share identity and navigation cache only on a complete reply.
   if(rdpListing.value&&rdpListing.value.shareId!==preview.shareId)return
   displayRdpListing({...preview,rootLabel:preview.rootLabel||rdpListing.value?.rootLabel||''},index)
  })
  if(revision!==rdpRevision||id!==props.rdp?.session)return
  if(result===null){pluginUnresponsive.value=true;return}
  if(rdpListing.value&&rdpListing.value.shareId!==result.shareId){
   recentRdpListings.clear();rdpHistory.value=[];rdpCursor.value=-1;index=undefined
  }
  pluginUnresponsive.value=false;pluginSetup.value=false
  rememberRdpListing(result)
  displayRdpListing(result,index)
 }catch(error){
  if(revision===rdpRevision){pluginUnresponsive.value=false;rdpError.value=errorMessage(error);if(rdpListing.value)showError(error)}
 }finally{if(revision===rdpRevision)pendingRdpPath.value=''}
}
const visibleRdpSession=computed(()=>props.active&&!pickerVisible.value&&!props.connecting?props.rdp?.session:undefined)
// Selecting an already-connected desktop closes the picker and binds its session
// in one render. Reset before starting the probe so its reply owns this revision.
watch([()=>props.rdp?.session,visibleRdpSession],([id,visible],[previousId])=>{
 if(id!==previousId){
  mutationRevision++;mutating.value=false;dialog.value=false
  pluginSetup.value=false;pluginUnresponsive.value=false;rdpRevision++;recentRdpListings.clear();rdpListing.value=null
  rdpHistory.value=[];rdpCursor.value=-1;pendingRdpPath.value='';rdpError.value=''
 }
 if(visible&&!rdpListing.value&&!rdpLoading.value)void loadRdp('/')
},{immediate:true})
onBeforeUnmount(()=>{rdpRevision++})
// Probe only while this pane is waiting. Leaving the host or the page stops retries.
watch([visibleRdpSession,pluginSetup,pluginUnresponsive,rdpLoading,()=>!!rdpListing.value],
 ([visible,setup,unresponsive,loading,listed],_,onCleanup)=>{
  if(!visible||(!setup&&!unresponsive)||loading||listed)return
  const timer=setTimeout(()=>void loadRdp('/'),1200)
  onCleanup(()=>clearTimeout(timer))
 })
function declinePlugin(){
 pluginSetup.value=false
 emit('closeTarget')
 hostPicker.value=true
}
watch([pluginSetup,()=>props.active,()=>props.rdp?.session,pickerVisible],()=>{
 pluginAttempt++;pluginTransfer.value='idle'
},{flush:'sync'})
async function sendPlugin(){
 const id=props.rdp?.session,bridge=window.termdesk?.rdp
 if(!id||!bridge||!visibleRdpSession.value||rdpListing.value||pluginTransfer.value==='sending')return
 if(!pluginSetup.value&&!pluginUnresponsive.value)return
 pluginSetup.value=true
 if(window.termdesk?.window?.platform==='win32'){emit('preparePlugin',id);return}
 const attempt=++pluginAttempt
 pluginTransfer.value='sending'
 try{
  await bridge.sendFilePlugin(id)
  if(!disposed&&attempt===pluginAttempt)pluginTransfer.value='offered'
 }catch(error){
  if(!disposed&&attempt===pluginAttempt){pluginTransfer.value='failed';showError(error)}
 }
}
const endpoint=computed<FileEndpoint>(()=>{
 if(props.rdp)return props.rdp.session&&rdpListing.value&&!pickerVisible.value?{kind:'rdp',session:props.rdp.session,rootLabel:rdpListing.value.rootLabel,listing:rdpListing.value,busy:mutating.value||rdpLoading.value||!!rdpError.value||!!props.rdpCopying}:{kind:'empty'}
 if(mode.value==='local'&&root.value)return{kind:'local',root:root.value,listing:local.value,busy:localBusy.value||defaultLocalBusy.value}
 if(mode.value==='remote'&&session.value)return{kind:'remote',session:session.value,listing:remote.value,busy:remoteBusy.value||mutating.value||props.connecting}
 return{kind:'empty'}
})
watch(endpoint,value=>emit('endpoint',value),{immediate:true,flush:'sync'})
function errorMessage(value:unknown){return value instanceof Error?value.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'文件操作失败'}
function reportError(message:string){if(!disposed)error.value=message}
function showError(value:unknown){reportError(errorMessage(value))}
watch(()=>[props.active,error.value,notice.value] as const,([active,failure,message])=>{
 if(!active||disposed||(!failure&&!message))return
 error.value='';notice.value=''
 const prefix=props.side==='left'?'左栏：':'右栏：'
 if(failure)notify(prefix+failure,'error')
 if(message)notify(prefix+message,'info')
})
function appendRemoteLog(value:string){remoteLogs.value=[...remoteLogs.value.slice(-49),value]}
function remoteJoin(base:string,part:string){return(base==='/'?'':base)+'/'+part}
const preview=ref<{path:string;text?:string;error?:string}|null>(null)
async function previewConfig(id:string,path:string){
 preview.value={path}
 const current=preview.value
 try{
  if(!api?.previewText)throw new Error('当前桌面版本无法预览配置文件')
  const text=await api.previewText(id,path)
  if(preview.value===current)preview.value={path,text}
 }catch(error){if(preview.value===current)preview.value={path,error:errorMessage(error)}}
}
watch(()=>props.active,active=>{if(!active)preview.value=null})
function resetTarget(){
 preview.value=null
 localVersion++;localSelectionRevision++;remoteVersion++;mutationRevision++;connectionRevision++
 localBusy.value=false;defaultLocalBusy.value=false;remoteBusy.value=false;mutating.value=false
 dialog.value=false;permissionsDialog.value=false;permissionItems.value=[];name.value=''
 error.value='';notice.value='';remote.value={path:'',items:[]};remotePaths.value=[];remoteCursor.value=-1;remoteSelected.value='';remoteLogs.value=[];remoteState.value='idle';remoteMessage.value=''
}
function prepareConnection(){const previous=mode.value==='remote'?session.value:'';resetTarget();session.value='';mode.value='empty';hostPicker.value=false;if(previous)emit('retireSession',previous)}
function selectRemote(id:string,path?:string,fileTarget?:SftpFileTarget){
 if(disposed)return
 const same=mode.value==='remote' && session.value===id
 if(!same){
  const previous=mode.value==='remote'?session.value:''
  resetTarget();session.value=id;mode.value='remote'
  if(previous&&previous!==id)emit('retireSession',previous)
 }
 hostPicker.value=false
 if(!props.active)return
 if(path || !same || (!remote.value.path && !remoteBusy.value))
  void loadRemote(path??'.','push',fileTarget?.action==='select'?fileTarget.path.split('/').pop():undefined)
 if(fileTarget?.action==='preview')void previewConfig(id,fileTarget.path)
}
async function selectLocal(){
 if(disposed)return
 const previous=mode.value==='remote'?session.value:''
 if(mode.value!=='local'){resetTarget();session.value='';mode.value='local'}
 hostPicker.value=false
 if(previous)emit('retireSession',previous)
 if(props.active){if(!root.value)await loadDefaultLocal();else if(!localLoaded)await loadLocal()}
}
async function loadLocal(path=local.value.path,navigation:'push'|'refresh'|number='refresh'){
 if(!api||!root.value||disposed||mode.value!=='local'||(!props.active&&!localLoaded))return
 const version=++localVersion,token=root.value.token;localBusy.value=true;if(navigation!=='refresh')error.value=''
 try{
  const listing=await api.localList(token,path)
  if(disposed||version!==localVersion||mode.value!=='local'||root.value?.token!==token)return
  local.value=listing;localLoaded=true
  if(typeof navigation==='number')localCursor.value=navigation
  else if(!localPaths.value.length||navigation==='push'&&localPaths.value[localCursor.value]!==listing.path){localPaths.value=[...localPaths.value.slice(0,localCursor.value+1),listing.path];localCursor.value=localPaths.value.length-1}
 }catch(value){if(!disposed&&version===localVersion&&mode.value==='local')showError(value)}finally{if(!disposed&&version===localVersion)localBusy.value=false}
}
async function loadDefaultLocal(){
 if(!api?.defaultLocal||root.value||defaultLocalBusy.value||disposed||mode.value!=='local'||!props.active)return
 const revision=++localSelectionRevision;defaultLocalBusy.value=true
 try{
  const value=await api.defaultLocal()
  if(disposed||revision!==localSelectionRevision||mode.value!=='local')return
  if(value){root.value=value;local.value={path:'',items:[]};localPaths.value=[];localCursor.value=-1;localLoaded=false;await loadLocal('')}
  else reportError('无法打开默认本机目录，请重新选择目录')
 }catch(value){if(!disposed&&revision===localSelectionRevision&&mode.value==='local')showError(value)}finally{if(!disposed&&revision===localSelectionRevision)defaultLocalBusy.value=false}
}
async function choose(){
 if(mode.value!=='local')return
 const revision=++localSelectionRevision,wasLoading=localBusy.value;localVersion++;localBusy.value=false;defaultLocalBusy.value=false
 try{const value=await api?.chooseLocal();if(disposed||revision!==localSelectionRevision||mode.value!=='local')return;if(value){root.value=value;local.value={path:'',items:[]};localPaths.value=[];localCursor.value=-1;localLoaded=false;error.value='';await loadLocal('')}else if(wasLoading&&root.value)await loadLocal()}catch(value){if(!disposed&&revision===localSelectionRevision&&mode.value==='local')showError(value)}
}
const remoteBrowser=ref<InstanceType<typeof RemoteDirectoryView>>()
async function loadRemote(path=remote.value.path||'.',navigation:'push'|'refresh'|number='refresh',selectName?:string){
 if(!api||!session.value||disposed||mode.value!=='remote'||(!props.active&&!remote.value.path))return
 const version=++remoteVersion,id=session.value,initial=!remote.value.path;remoteBusy.value=true;if(navigation!=='refresh')error.value=''
 if(initial){remoteState.value='connecting';remoteMessage.value='正在打开 SFTP 文件连接';appendRemoteLog('使用所选的已连接会话')}
 appendRemoteLog(initial?'开始读取远程登录目录':'开始读取远程目录')
 try{
  const listing=await api.remoteList(id,path)
  if(disposed||version!==remoteVersion||mode.value!=='remote'||id!==session.value)return
  remote.value=listing;remoteSelected.value='';remoteState.value='connected';remoteMessage.value='SFTP 文件列表已就绪'
  if(typeof navigation==='number')remoteCursor.value=navigation
  else if(!remotePaths.value.length||navigation==='push'&&remotePaths.value[remoteCursor.value]!==listing.path){remotePaths.value=[...remotePaths.value.slice(0,remoteCursor.value+1),listing.path];remoteCursor.value=remotePaths.value.length-1}
  appendRemoteLog(`远程目录读取完成，共 ${listing.items.length} 项`)
  if(selectName){
   await nextTick()
   if(!disposed && version===remoteVersion && session.value===id && props.active){
    if(listing.items.some(item=>item.name===selectName))await remoteBrowser.value?.revealFile(selectName)
    else notice.value='目录中已找不到该文件'
   }
  }
 }catch(value){if(disposed||version!==remoteVersion||mode.value!=='remote'||id!==session.value)return;const message=errorMessage(value);appendRemoteLog('远程目录读取失败：'+message);if(initial){remoteState.value='error';remoteMessage.value=message}reportError(message)}finally{if(!disposed&&version===remoteVersion&&id===session.value)remoteBusy.value=false}
}
function navigateLocal(path:string){if(!localBusy.value)void loadLocal(path,'push')}
async function navigateLocalAncestor(levels:number){
 if(!api?.localAncestor||!root.value||disposed||mode.value!=='local'||localBusy.value||defaultLocalBusy.value||!Number.isInteger(levels)||levels<1)return
 const previous=root.value,version=++localVersion,revision=++localSelectionRevision
 localBusy.value=true;error.value=''
 try{
  const value=await api.localAncestor(previous.token,levels)
  if(disposed||version!==localVersion||revision!==localSelectionRevision||mode.value!=='local'||root.value?.token!==previous.token)return
  const windows=/^[a-z]:[\\/]|^\\\\/i.test(previous.label),parts=(path:string)=>(windows?path.replace(/\\/g,'/'):path).split('/').filter(Boolean)
  const prefix=parts(previous.label).slice(parts(value.root.label).length).join('/')
  const history=localPaths.value.slice(0,localCursor.value+1).map(path=>[prefix,path].filter(Boolean).join('/'))
  if(history.at(-1)!==value.listing.path)history.push(value.listing.path)
  root.value=value.root;local.value=value.listing;localLoaded=true;localPaths.value=history;localCursor.value=history.length-1
 }catch(value){if(!disposed&&version===localVersion&&revision===localSelectionRevision&&mode.value==='local')showError(value)}
 finally{if(!disposed&&version===localVersion)localBusy.value=false}
}
function navigateRemote(path:string){if(!remoteBusy.value&&!mutating.value)void loadRemote(path,'push')}
function back(){if(mode.value==='local'){if(localCursor.value>0&&!localBusy.value)void loadLocal(localPaths.value[localCursor.value-1],localCursor.value-1)}else if(remoteCursor.value>0&&!remoteBusy.value&&!mutating.value)void loadRemote(remotePaths.value[remoteCursor.value-1],remoteCursor.value-1)}
function forward(){if(mode.value==='local'){if(localCursor.value>=0&&localCursor.value<localPaths.value.length-1&&!localBusy.value)void loadLocal(localPaths.value[localCursor.value+1],localCursor.value+1)}else if(remoteCursor.value>=0&&remoteCursor.value<remotePaths.value.length-1&&!remoteBusy.value&&!mutating.value)void loadRemote(remotePaths.value[remoteCursor.value+1],remoteCursor.value+1)}
function refresh(){if(props.rdp?.session){void loadRdp(rdpListing.value?.path||'/');return}if(mode.value==='local'){if(root.value)void loadLocal();else void loadDefaultLocal()}else if(mode.value==='remote')void loadRemote()}
function cancelHostPicker(){hostPicker.value=false;void nextTick(()=>paneElement.value?.querySelector<HTMLButtonElement>('.remote-location,.choose-pane-host')?.focus())}
function currentItems(items:FileItem[]){const names=new Set<string>(),listing=rdpListing.value??(mode.value==='local'?local.value:remote.value);return items.filter(item=>{if(names.has(item.name)||!listing.items.some(value=>value.name===item.name))return false;names.add(item.name);return true})}
function transferItems(items:FileItem[]){if(!props.canTransfer||props.connecting||endpoint.value.kind==='empty'||endpoint.value.busy)return;const targets=currentItems(items).filter(item=>item.kind==='file'||item.kind==='directory');if(targets.length)emit('transfer',targets)}
function dragItems(event:DragEvent|PointerEvent,items:FileItem[]){
 const targets=currentItems(items).filter(item=>item.kind==='file'||item.kind==='directory')
 if(!props.active||!props.canDrag||props.connecting||pickerVisible.value||endpoint.value.kind==='empty'||endpoint.value.busy||!targets.length||targets.length!==items.length){event.preventDefault();return}
 return targets
}
function startDrag(event:DragEvent,items:FileItem[]){const targets=dragItems(event,items);if(targets)emit('dragStart',event,targets)}
function startNativeDrag(event:PointerEvent,items:FileItem[]){if(!props.nativeDrag){event.preventDefault();return}const targets=dragItems(event,items);if(targets)emit('nativeDragStart',event,targets)}
const directoryDragEvents={dragStart:startDrag,nativeDragStart:startNativeDrag,dragEnd:()=>emit('dragEnd'),dragOver:(event:DragEvent,directory:string|null)=>emit('dragOver',event,directory),dragLeave:(event:DragEvent)=>emit('dragLeave',event),drop:(event:DragEvent,directory:string|null)=>emit('drop',event,directory)}
function mutate(which:'mkdir'|'rename'){if(!fileMutationTarget()||mutating.value)return;action.value=which;name.value=which==='rename'?remoteSelected.value:'';dialog.value=true}
function renameRemote(item:FileItem){remoteSelected.value=item.name;mutate('rename')}
function currentMutation(revision:number,id:string){return!disposed&&mode.value==='remote'&&revision===mutationRevision&&id===session.value}
function currentConnection(revision:number,id:string){return!disposed&&mode.value==='remote'&&revision===connectionRevision&&id===session.value}
type FileAction='mkdir'|'rename'|'delete'
function fileMutationTarget(){
 if(props.rdp){
  const id=props.rdp.session,listing=rdpListing.value,bridge=window.termdesk?.rdp
  if(!bridge||!id||!listing||rdpLoading.value||rdpError.value||props.rdpCopying)return
  const {path,shareId}=listing
  return {
   current:()=>props.rdp?.session===id&&rdpListing.value?.path===path&&rdpListing.value?.shareId===shareId,
   apply:(action:FileAction,name:string,newName?:string)=>bridge.fileMutate({id,parent:path,share:shareId,action,name,newName}),
   refresh:()=>{recentRdpListings.clear();return loadRdp(path)}
  }
 }
 if(!api||mode.value!=='remote'||!session.value||!remote.value.path)return
 const id=session.value,path=remote.value.path
 return {
  current:()=>!props.rdp&&mode.value==='remote'&&session.value===id&&remote.value.path===path,
  apply:(action:FileAction,name:string,newName?:string)=>api.mutate(id,action,action==='mkdir'?path:remoteJoin(path,name),action==='mkdir'?name:newName),
  refresh:()=>loadRemote()
 }
}
async function save(){
 const target=fileMutationTarget()
 if(!target||mutating.value)return
 const revision=++mutationRevision;mutating.value=true
 try{
  const renaming=action.value==='rename'
  const changed=await target.apply(action.value,renaming?remoteSelected.value:name.value,renaming?name.value:undefined)
  if(disposed||revision!==mutationRevision||!target.current()||!changed)return
  dialog.value=false;await target.refresh()
 }catch(error){if(!disposed&&revision===mutationRevision&&target.current())showError(error)}
 finally{if(revision===mutationRevision)mutating.value=false}
}
async function removeRemote(items:FileItem[]){
 const target=fileMutationTarget(),targets=currentItems(items)
 if(!target||mutating.value||!targets.length)return
 const revision=++mutationRevision;mutating.value=true
 const current=()=>!disposed&&revision===mutationRevision&&target.current()
 let changed=false
 try{
  for(const item of targets){
   if(!current()||!await target.apply('delete',item.name))break
   changed=true
  }
 }catch(error){if(current())showError(error)}
 finally{try{if(changed&&current())await target.refresh()}finally{if(revision===mutationRevision)mutating.value=false}}
}
async function openRemoteFile(item:FileItem,chooseApp:boolean){
 if(!api||!session.value||item.kind!=='file'||mode.value!=='remote')return
 if(!api.openRemote){reportError('当前桌面版本暂不支持打开远程文件');return}
 const id=session.value,revision=connectionRevision
 try{const result=await api.openRemote(id,remoteJoin(remote.value.path,item.name),chooseApp);if(result!==false&&currentConnection(revision,id))notice.value='已下载临时副本并打开；编辑后需手动上传'}catch(value){if(currentConnection(revision,id))showError(value)}
}
function permissionMode(item:FileItem){
 const permissions=item.permissions;if(!permissions||!/^[-dlcbps][r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]$/.test(permissions))return''
 const text=permissions.slice(-9);let value=0
 for(let index=0;index<9;index++){const letter=text[index];if(index%3===0&&letter==='r'||index%3===1&&letter==='w'||index%3===2&&['x','s','t'].includes(letter))value|=1<<(8-index)}
 if(/[sS]/.test(text[2]))value|=0o4000;if(/[sS]/.test(text[5]))value|=0o2000;if(/[tT]/.test(text[8]))value|=0o1000
 return value.toString(8).padStart(3,'0')
}
function askPermissions(items:FileItem[]){const targets=currentItems(items).filter(item=>item.kind==='file'||item.kind==='directory');if(!targets.length){reportError('请选择普通文件或目录');return}if(!api?.chmod){reportError('当前桌面版本暂不支持修改远程权限');return}permissionItems.value=targets;permissionsMode.value=permissionMode(targets[0]);permissionsDialog.value=true}
async function savePermissions(){
 if(!/^[0-7]{3,4}$/.test(permissionsMode.value)){reportError('请输入 3 或 4 位八进制权限，例如 644 或 0755');return}
 if(!api?.chmod||!session.value||!permissionItems.value.length||mode.value!=='remote')return
 const revision=++mutationRevision,id=session.value,path=remote.value.path,targets=[...permissionItems.value],value=parseInt(permissionsMode.value,8);mutating.value=true
 try{let changed=false;for(const item of targets){if(!currentMutation(revision,id))return;const result=await api.chmod(id,remoteJoin(path,item.name),value);if(!currentMutation(revision,id))return;if(result===false){if(changed)await loadRemote();return}changed=true}if(!currentMutation(revision,id))return;permissionsDialog.value=false;permissionItems.value=[];if(changed)await loadRemote()}catch(failure){if(currentMutation(revision,id))showError(failure)}finally{if(currentMutation(revision,id))mutating.value=false}
}
watch(()=>props.sessions,values=>{if(mode.value==='remote'&&session.value&&!values.some(value=>value.id===session.value))prepareConnection()},{deep:true})
watch(()=>props.active,value=>{if(!value)return;if(mode.value==='local'){if(!root.value)void loadDefaultLocal();else if(!localLoaded)void loadLocal()}else if(mode.value==='remote'&&session.value&&remoteState.value==='idle'&&!remoteBusy.value)void loadRemote('.')},{immediate:true})
onMounted(()=>emit('connectionTarget',connectionStage.value||null))
onBeforeUnmount(()=>{emit('connectionTarget',null);disposed=true;localVersion++;localSelectionRevision++;remoteVersion++;mutationRevision++;connectionRevision++})
defineExpose({selectRemote,selectLocal,prepareConnection,refresh,reportError})
</script>

<template>
<section ref="paneElement" class="sftp-pane-shell" :data-side="side" :aria-label="side==='left'?'左侧文件栏':'右侧文件栏'">
 <div ref="connectionStage" v-show="connecting||(rdp&&!rdp.session&&!pickerVisible)" class="file-pane sftp-connection-stage" :aria-label="rdp?'建立 Windows 文件连接':'建立 SFTP 连接'"/>
 <SftpHostPicker v-if="pickerVisible&&!connecting" :hosts="hosts" :groups="groups" @cancel="cancelHostPicker" @local="emit('local')" @connect="emit('connectHost',$event)"/>
 <RemoteDirectoryView v-if="rdp?.session&&rdpListing&&!pickerVisible" rdp :rdp-root="rdpListing.rootLabel" :copying="rdpCopying" :sessions="[{id:rdp.session,name:rdp.name+' · RDP',address:''}]" :session="rdp.session" :listing="rdpListing" :busy="mutating||!!rdpCopying" :read-error="rdpError" :read-status="pendingRdpPath?(recentRdpListings.has(pendingRdpPath)?'正在刷新…':'正在打开目录…'):''" :can-back="rdpCursor>0" :can-forward="rdpCursor<rdpHistory.length-1" :can-download="canTransfer" :can-drag="canDrag" :drop-active="dropActive" :drop-directory="dropDirectory" :transfer-reason="transferReason" :side="side" :transfer-destination="transferDestination" v-on="directoryDragEvents" @select-host="hostPicker=true" @navigate="loadRdp($event)" @back="loadRdp(rdpHistory[rdpCursor-1],rdpCursor-1)" @forward="loadRdp(rdpHistory[rdpCursor+1],rdpCursor+1)" @refresh="refresh" @mkdir="mutate('mkdir')" @rename="renameRemote" @remove="removeRemote" @upload="transferItems" @close="emit('closeTarget')" @error="reportError"/>
 <section v-else-if="rdp?.session&&!pickerVisible&&!connecting" class="file-pane rdp-file-pane">
  <header class="pane-empty-header"><Button variant="ghost" class="choose-pane-host" aria-label="选择文件位置" @click="hostPicker=true"><Server/><span>{{rdp.name}} · RDP</span><ChevronDown/></Button></header>
  <div v-if="pluginSetup" class="file-empty-state">
   <h2 role="status">{{pluginTransfer==='sending'?'正在发送 Windows 插件…':pluginTransfer==='failed'?'插件发送失败':'正在等待 Windows 文件服务…'}}</h2>
   <p v-if="pluginTransfer!=='sending'">首次使用请在独立的远程桌面标签页打开 TermDeskFiles.exe。服务响应后，此处会显示文件列表。</p>
   <Button v-if="pluginTransfer!=='sending'" :disabled="rdpLoading" @click="sendPlugin">重新发送</Button>
   <Button variant="ghost" @click="declinePlugin">返回选择主机</Button>
  </div>
  <div v-else class="file-empty-state">
   <template v-if="pluginUnresponsive">
    <h2 role="status">尚未收到 Windows 文件服务响应</h2>
    <p>点击后会通过当前 RDP 会话发送插件。请在远端桌面或文件夹中打开 TermDeskFiles.exe，文件列表会自动显示。</p>
    <Button @click="sendPlugin">准备 Windows 插件</Button>
   </template>
   <template v-else-if="rdpError">
    <h2>无法读取 Windows 目录</h2>
    <p role="status">{{rdpError}}</p>
    <Button @click="refresh">重试</Button>
   </template>
   <template v-else>
    <Monitor class="rdp-state-icon" aria-hidden="true"/>
    <h2 role="status">正在连接</h2>
   </template>
   <Button variant="ghost" @click="declinePlugin">返回选择主机</Button>
  </div>
 </section>
 <section v-if="!rdp&&mode==='empty'&&!pickerVisible&&!connecting" class="file-pane sftp-connect-empty" aria-label="未连接主机">
  <div class="file-empty-state">
   <span aria-hidden="true"><Folder/></span>
   <h2>连接主机</h2>
   <Button class="choose-pane-host" @click="hostPicker=true">选择主机</Button>
  </div>
 </section>
 <RemoteDirectoryView v-if="mode==='local'&&root" :drop-active="dropActive" :drop-directory="dropDirectory" :can-drag="canDrag" :native-drag="nativeDrag" v-on="directoryDragEvents" v-show="!rdp&&!pickerVisible&&!connecting" :key="root.token" class="local-browser" local :local-root="root.label" :sessions="[]" :session="root.token" :listing="local" :busy="localBusy||defaultLocalBusy" :can-back="localCursor>0" :can-forward="localCursor>=0&&localCursor<localPaths.length-1" :can-download="canTransfer" :transfer-reason="transferReason" :side="side" :transfer-destination="transferDestination" @select-host="hostPicker=true" @navigate="navigateLocal" @navigate-ancestor="navigateLocalAncestor" @back="back" @forward="forward" @refresh="refresh" @choose="choose" @upload="transferItems" @error="reportError"/>
 <section v-else-if="mode==='local'" v-show="!rdp&&!pickerVisible&&!connecting" class="file-pane file-pane-empty" aria-label="本机文件"><header class="pane-empty-header"><Button variant="ghost" class="choose-pane-host" aria-label="选择文件位置" @click="hostPicker=true"><HardDrive/><span>Local</span><ChevronDown/></Button><Button @click="choose">选择目录</Button></header><div class="file-empty-state"><span><HardDrive/></span><h2>本机文件</h2><p v-if="defaultLocalBusy" role="status">正在打开本机目录…</p></div></section>
 <RemoteDirectoryView ref="remoteBrowser" v-if="mode==='remote'&&session&&remoteState==='connected'" :drop-active="dropActive" :drop-directory="dropDirectory" :can-drag="canDrag" :native-drag="nativeDrag" v-on="directoryDragEvents" v-show="!pickerVisible&&!connecting" :sessions="sessions" :session="session" :listing="remote" :busy="remoteBusy||mutating" :can-back="remoteCursor>0" :can-forward="remoteCursor>=0&&remoteCursor<remotePaths.length-1" :can-download="canTransfer" :transfer-reason="transferReason" :side="side" :transfer-destination="transferDestination" @select-host="hostPicker=true" @navigate="navigateRemote" @back="back" @forward="forward" @refresh="refresh" @mkdir="mutate('mkdir')" @rename="renameRemote" @remove="removeRemote" @download="transferItems" @open-file="openRemoteFile" @permissions="askPermissions" @close="emit('closeTarget')" @error="reportError"/>
 <section v-if="mode==='remote'&&remoteState!=='connected'" v-show="!rdp&&!pickerVisible&&!connecting" class="file-pane" aria-label="远程文件"><header class="pane-empty-header"><Button variant="ghost" class="choose-pane-host" aria-label="选择文件位置" @click="hostPicker=true"><Server/><span>{{remoteHost.name}}</span><ChevronDown/></Button></header><ConnectionProgress :host="remoteHost" protocol="SFTP" :state="remoteState" :busy="remoteBusy" :message="remoteMessage" :logs="remoteLogs" close-label="关闭文件连接" @close="emit('closeTarget')"><Button v-if="remoteState==='error'" variant="primary" @click="loadRemote('.')">重新连接</Button></ConnectionProgress></section>
 <Dialog :open="active&&!!preview" title="服务配置文件" :description="preview?.path" wide @update:open="preview=null">
  <p v-if="preview?.error" class="op-error" role="alert">{{preview.error}}</p>
  <p v-else-if="preview?.text===undefined" role="status">正在读取配置文件…</p>
  <pre v-else class="config-preview" tabindex="0">{{preview.text||'（空文件）'}}</pre>
 </Dialog>
 <Dialog :open="active&&permissionsDialog" title="修改远程权限" :busy="mutating" @update:open="permissionsDialog=$event" @close-auto-focus="!active&&$event.preventDefault()"><form :id="permissionsFormId" class="host-form" @submit.prevent="savePermissions"><p>已选择 {{permissionItems.length}} 项，保存时将逐项确认目标路径。</p><ul class="permission-targets"><li v-for="item in permissionItems" :key="item.name">{{item.name}}</li></ul><label>八进制权限<Input v-model="permissionsMode" label="远程权限" placeholder="例如：644 或 0755" inputmode="numeric" pattern="[0-7]{3,4}" data-validation-message="请输入 3 或 4 位八进制权限，例如 644 或 0755" maxlength="4" required/></label></form><template #footer><Button :disabled="mutating" @click="permissionsDialog=false">取消</Button><Button variant="primary" type="submit" :form="permissionsFormId" :disabled="mutating||!permissionsMode">保存</Button></template></Dialog>
 <Dialog :open="active&&dialog" :title="action==='mkdir'?'新建远程目录':'重命名远程项目'" :busy="mutating" @update:open="dialog=$event" @close-auto-focus="!active&&$event.preventDefault()"><form :id="nameFormId" class="host-form" @submit.prevent="save"><label>名称<Input v-model="name" label="远程项目名称" maxlength="255" required/></label></form><template #footer><Button :disabled="mutating" @click="dialog=false">取消</Button><Button variant="primary" type="submit" :form="nameFormId" :disabled="mutating||!name.trim()">保存</Button></template></Dialog>
</section>
</template>

<style scoped>
.rdp-file-pane{display:flex;flex-direction:column}
.sftp-pane-shell{position:relative;isolation:isolate;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;font-family:var(--sftp-font-family,inherit);color:var(--sftp-foreground,var(--foreground));background:var(--sftp-background,var(--background))}
.sftp-pane-shell+.sftp-pane-shell{border-left:1px solid var(--sftp-border,var(--border))}
.sftp-pane-shell>.file-pane{flex:1;height:auto;min-height:0;background:var(--sftp-background,var(--background));color:var(--sftp-foreground,var(--foreground))}
.sftp-pane-shell>.file-pane>header,.sftp-pane-shell>.file-pane>footer{background:var(--sftp-surface,var(--surface))}
.sftp-pane-shell>.file-pane .file-empty-state{color:var(--sftp-muted-foreground,var(--muted-foreground))}
.sftp-pane-shell>.file-pane .file-empty-state h2{color:var(--sftp-foreground,var(--foreground))}
.sftp-connect-empty{overflow:auto}
.sftp-connect-empty .file-empty-state>span{border:1px solid var(--sftp-border,var(--border));background:linear-gradient(135deg,var(--sftp-surface,var(--surface)),var(--sftp-muted,var(--muted)))}
.sftp-connect-empty .file-empty-state>span>svg{color:var(--sftp-foreground,var(--foreground));fill:currentColor}
.sftp-connect-empty .choose-pane-host{height:36px;padding-inline:16px;border-radius:10px;background:var(--sftp-muted,var(--muted));color:var(--sftp-foreground,var(--foreground))}
.sftp-connect-empty .choose-pane-host:hover{background:var(--sftp-hover,var(--muted))}
.sftp-connection-stage{overflow:auto}
.sftp-connection-stage :deep(.connection-view),.sftp-pane-shell>.file-pane>.connection-view{padding:clamp(48px,10vh,120px) 24px 32px;min-height:0;flex:1;background:var(--sftp-background,var(--background))}
.sftp-connection-stage :deep(.connection-panel){width:min(100%,388px)}
.pane-empty-header{justify-content:space-between}.pane-empty-header .choose-pane-host{padding-inline:12px;display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;height:36px;border:0;border-radius:9px;background:transparent;color:var(--sftp-foreground,var(--foreground));font-size:13px;font-weight:500}.choose-pane-host span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.choose-pane-host svg{width:20px;height:20px;flex-shrink:0}.choose-pane-host svg:last-child{width:14px;height:14px}.pane-empty-header .choose-pane-host:hover{background:var(--sftp-hover,var(--muted))}
.permission-targets{max-height:120px;overflow:auto;margin:0;padding-left:20px;overflow-wrap:anywhere;color:var(--muted-foreground);font-size:12px}
@media(max-width:700px){.sftp-pane-shell{height:420px;min-height:360px;flex-shrink:0}.sftp-pane-shell+.sftp-pane-shell{border-left:0;border-top:1px solid var(--sftp-border,var(--border))}.sftp-connection-stage :deep(.connection-view),.sftp-pane-shell>.file-pane>.connection-view{padding:32px 20px}}
</style>

<style scoped>
.config-preview{margin:0;max-height:60vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;font:12px/1.6 'Source Code Pro',monospace}
</style>
