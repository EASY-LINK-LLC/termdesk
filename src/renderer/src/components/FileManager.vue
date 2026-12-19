<script setup lang="ts">
import type { SftpFileTarget } from '../../../shared/sftpWorkspace'
import type { GroupRow } from '../../../shared/hostGroups'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { Upload, Download, Copy } from '@lucide/vue'
import type { FileItem, NativeDragEvent, NativeDragItem, Transfer, TransferRequest } from '../../../shared/files'
import { transferSessions } from '../../../shared/files'
import type { Host } from '../../../shared/model'
import { filePaneDisplayPath } from '../../../shared/sftpWorkspace'
import type { FileEndpoint, FilePaneId, FileSession, RdpFilePane } from '../../../shared/sftpWorkspace'
import Button from './ui/Button.vue'
import { notify } from '../tips'
import SftpPane from './SftpPane.vue'
import { TransferProgressMeter, transferSize, transferRemaining } from '../transferProgress'
const props=withDefaults(defineProps<{sessions:FileSession[];rdpPanes?:Partial<Record<FilePaneId,RdpFilePane>>;hosts?:Host[];groups?:GroupRow[];active?:boolean;connecting?:Partial<Record<FilePaneId,boolean>>}>(),{hosts:()=>[],groups:()=>[],active:true,connecting:()=>({})})
const emit=defineEmits<{preparePlugin:[session:string];connectHost:[id:string,side:FilePaneId];selectSession:[id:string,side:FilePaneId];local:[side:FilePaneId];closeTarget:[side:FilePaneId];connectionTarget:[element:HTMLElement|null,side:FilePaneId];releaseSession:[id:string]}>()
interface PaneHandle {selectRemote(id:string,path?:string,fileTarget?:SftpFileTarget):void;selectLocal():Promise<void>;prepareConnection():void;refresh():void;reportError(message:string):void}
const sides:FilePaneId[]=['left','right'],panes=new Map<FilePaneId,PaneHandle>()
const endpoints=reactive<Record<FilePaneId,FileEndpoint>>({left:{kind:'empty'},right:{kind:'empty'}})
const api=window.termdesk?.files,transfers=ref<Transfer[]>([])
const meter=new TransferProgressMeter(),progressTime=ref(performance.now())
let progressTimer:ReturnType<typeof setInterval>|undefined
const dragType='application/x-termdesk-files',dropSide=ref<FilePaneId|''>(''),dropDirectory=ref<string|null>(null)
const drag=ref<{token:string;side:FilePaneId;sourceKey:string;targetKey:string;items:FileItem[];native?:boolean}|null>(null)
const requests=new Map<string,TransferRequest>(),origins=new Map<string,FilePaneId>(),retiredSessions=new Set<string>(),submissions=new Map<string,number>()
const recipients=new Map<string,FilePaneId>(),refreshedTransfers=new Set<string>()
const nativeSubmissions=new Map<string,number>(),pendingFailures=new Set<string>()
const nativeDragAvailable=ref(false),nativeDrags=new Map<string,{side:FilePaneId;session:string;ended:boolean}>()
let disposed=false,stop=()=>{},stopNative=()=>{}
const activeTransfers=computed(()=>transfers.value.filter(task=>task.state==='queued'||task.state==='running'))
const progressRows=computed(()=>activeTransfers.value.map(task=>({task,...meter.read(task,progressTime.value)})))
watch(()=>props.active&&activeTransfers.value.length>0,running=>{
 if(progressTimer!==undefined){clearInterval(progressTimer);progressTimer=undefined}
 if(running){progressTime.value=performance.now();progressTimer=setInterval(()=>{progressTime.value=performance.now()},1000)}
},{immediate:true})
function setPane(side:FilePaneId,value:unknown){if(value)panes.set(side,value as PaneHandle);else panes.delete(side)}
function referenced(id:string){return sides.some(side=>endpoints[side].kind==='remote'&&(endpoints[side] as Extract<FileEndpoint,{kind:'remote'}>).session===id)}
function releaseRetiredSessions(){if(disposed)return;for(const id of retiredSessions)if(!referenced(id)&&!submissions.get(id)&&!transfers.value.some(task=>transferSessions(task).includes(id)&&['queued','running'].includes(task.state))){retiredSessions.delete(id);emit('releaseSession',id)}}
function updateEndpoint(side:FilePaneId,value:FileEndpoint){
 endpoints[side]=value
 const current=drag.value
 if(current?.native){const source=endpoints[current.side];if(source.kind!=='remote'||endpointKey(source)!==current.sourceKey)abortDrag();else if(endpointKey(endpoints[opposite(current.side)])!==current.targetKey)clearDrop()}
 else if(current&&!currentDrag(opposite(current.side)))abortDrag()
 else if(!current&&dropSide.value===side&&!uploadDestination(side,dropDirectory.value))clearDrop()
 if(value.kind==='remote')retiredSessions.delete(value.session);releaseRetiredSessions()
}
function retireSession(id:string){retiredSessions.add(id);releaseRetiredSessions()}
function selectRemote(side:FilePaneId,id:string,path?:string,fileTarget?:SftpFileTarget){retiredSessions.delete(id);panes.get(side)?.selectRemote(id,path,fileTarget)}
function selectLocal(side:FilePaneId){return panes.get(side)?.selectLocal()}
function prepareConnection(side:FilePaneId){panes.get(side)?.prepareConnection()}
function opposite(side:FilePaneId):FilePaneId{return side==='left'?'right':'left'}
const rdpBusy=reactive<Record<FilePaneId,'send'|'receive'|''>>({left:'',right:''})
async function copyRdp(side:FilePaneId,items:FileItem[],targetPath:string){
 const other=opposite(side),source=endpoints[side],target=endpoints[other]
 const remote=source.kind==='rdp'?source:target.kind==='rdp'?target:null
 const local=source.kind==='local'?source:target.kind==='local'?target:null
 if(!remote||!local||!window.termdesk?.rdp)return
 const upload=source.kind==='local',rdpSide=upload?other:side
 const targetId=endpointKey(target)
 rdpBusy[rdpSide]=upload?'send':'receive'
 try{
  const completed=await window.termdesk.rdp.fileCopy({id:remote.session,root:local.root.token,path:upload?local.listing.path:targetPath,remoteDir:upload?targetPath:remote.listing.path,names:items.map(item=>item.name),direction:upload?'upload':'download'})
  if(completed)notify('已复制到另一栏','info')
 }catch(error){report(side,error)}
 finally{rdpBusy[rdpSide]='';if(targetId===endpointKey(endpoints[other]))panes.get(other)?.refresh()}
}
function canPairTransfer(side:FilePaneId){const a=endpoints[side],b=endpoints[opposite(side)];if(!props.active||a.kind==='empty'||b.kind==='empty'||props.connecting[side]||props.connecting[opposite(side)]||a.busy||b.busy)return false;if(a.kind==='rdp'||b.kind==='rdp')return a.kind==='local'||b.kind==='local';if(a.kind==='local'&&b.kind==='local')return false;if(a.kind==='remote'&&b.kind==='remote')return Boolean(a.listing.path&&b.listing.path);return a.kind==='remote'?Boolean(a.listing.path):b.kind==='remote'&&Boolean(b.listing.path)}
function canDrag(side:FilePaneId){const value=endpoints[side];return canPairTransfer(side)||Boolean(nativeDragAvailable.value&&props.active&&!props.connecting[side]&&value.kind==='remote'&&!value.busy&&value.listing.path)}
function canTransfer(side:FilePaneId,targetPath?:string){if(!canPairTransfer(side))return false;const a=endpoints[side],b=endpoints[opposite(side)];return!(a.kind==='remote'&&b.kind==='remote'&&a.session===b.session&&a.listing.path===(targetPath??b.listing.path))}
function transferDestination(source: FilePaneId) {
 const side = opposite(source)
 const target = endpoints[side]
 if (target.kind === 'empty' || props.connecting[side]) return ''
 if (target.kind === 'local') return 'Local · ' + filePaneDisplayPath(target.root.label, target.listing.path)
 if (target.kind === 'rdp') return (props.rdpPanes?.[side]?.name || 'RDP') + ' · ' + filePaneDisplayPath(target.rootLabel || '', target.listing.path)
 const session = props.sessions.find(item => item.id === target.session)
 return session && target.listing.path ? session.name + ' · ' + target.listing.path : ''
}
function transferReason(side:FilePaneId){const a=endpoints[side],b=endpoints[opposite(side)];if(a.kind==='empty'||b.kind==='empty')return'请先在另一栏打开目标目录';if(a.kind==='rdp'||b.kind==='rdp')return'请在另一栏打开本机目录';if(a.kind==='local'&&b.kind==='local')return'暂不支持本机目录之间复制';if(a.kind==='remote'&&b.kind==='remote'&&a.session===b.session&&a.listing.path===b.listing.path)return'源目录与目标目录相同';return'目录正在读取或连接中，请稍候'}
function targetKey(side:FilePaneId){return endpointKey(endpoints[side])}
function endpointKey(value:FileEndpoint){return value.kind==='local'?'local:'+value.root.token+':'+value.listing.path:value.kind==='remote'||value.kind==='rdp'?value.kind+':'+value.session+':'+value.listing.path:'empty'}
function destinationPath(target:FileEndpoint,directory:string|null){
 if(target.kind==='empty')return null
 const path=target.listing.path
 if(directory===null)return path
 if(!directory||directory==='.'||directory==='..'||/[\\/\x00-\x1f\x7f]/.test(directory)||!target.listing.items.some(item=>item.name===directory&&item.kind==='directory'))return null
 return(target.kind==='local'?(path?path+'/':''):(path==='/'?'':path)+'/')+directory
}
function clearDrop(){dropSide.value='';dropDirectory.value=null}
function clearDrag(){drag.value=null;clearDrop()}
function abortDrag(){const value=drag.value;if(value?.native&&!nativeDrags.get(value.token)?.ended)api?.cancelRemoteDrag(value.token);clearDrag()}
function htmlDragEnd(){if(!drag.value?.native)clearDrag()}
function blurDrag(){if(drag.value?.native)clearDrop();else clearDrag()}
function currentDrag(side:FilePaneId){const value=drag.value;return value&&side===opposite(value.side)&&canDrag(value.side)&&endpointKey(endpoints[value.side])===value.sourceKey&&targetKey(side)===value.targetKey?value:undefined}
function uploadDestination(side:FilePaneId,directory:string|null){const target=endpoints[side];if(!api?.uploadDropped||!props.active||props.connecting[side]||target.kind!=='remote'||target.busy||!target.listing.path)return;const path=destinationPath(target,directory);if(path!==null)return{session:target.session,path}}
function prepareDrag(side:FilePaneId,items:FileItem[]){
 abortDrag()
 const source=endpoints[side]
 if(!canDrag(side)||source.kind==='empty'||!items.length||items.some(item=>!['file','directory'].includes(item.kind)||!source.listing.items.some(value=>value.name===item.name&&value.kind===item.kind)))return
 const token=crypto.randomUUID()
 drag.value={token,side,sourceKey:endpointKey(source),targetKey:targetKey(opposite(side)),items:items.map(item=>({...item}))}
 return{token,source}
}
function startDrag(side:FilePaneId,event:DragEvent,items:FileItem[]){
 const data=event.dataTransfer
 if(!data||nativeDragAvailable.value&&endpoints[side].kind==='remote'){event.preventDefault();return}
 const value=prepareDrag(side,items);if(!value){event.preventDefault();return}
 try{data.clearData();data.setData(dragType,value.token);data.effectAllowed='copy'}catch{clearDrag();event.preventDefault()}
}
function startNativeDrag(side:FilePaneId,event:PointerEvent,items:FileItem[]){
 if(!nativeDragAvailable.value||!api||endpoints[side].kind!=='remote')return
 event.preventDefault()
 const value=prepareDrag(side,items);if(!value||value.source.kind!=='remote')return
 const {token,source}=value
 drag.value!.native=true;nativeDrags.set(token,{side,session:source.session,ended:false});reserveNative(source.session)
 try{api.startRemoteDrag(token,source.session,source.listing.path,items.map(item=>({name:item.name,kind:item.kind as NativeDragItem['kind']})))}catch(error){nativeDrags.delete(token);clearDrag();report(side,error);releaseNative(source.session,side)}
}
function internalDrag(data:DataTransfer){return data.types.includes(dragType)||Boolean(drag.value?.native&&!nativeDrags.get(drag.value.token)?.ended&&data.types.includes('text/plain'))}
function dragOver(side:FilePaneId,event:DragEvent,directory:string|null=null){
 const data=event.dataTransfer;if(!data)return
 if(!internalDrag(data)){
  if(!data.types.includes('Files'))return
  if(!uploadDestination(side,directory)){data.dropEffect='none';clearDrop();return}
  event.preventDefault();data.dropEffect='copy';dropSide.value=side;dropDirectory.value=directory;return
 }
 const value=currentDrag(side),path=destinationPath(endpoints[side],directory)
 if(!value||(path===null||!canTransfer(value.side,path))){data.dropEffect='none';clearDrop();return}
 event.preventDefault();data.dropEffect='copy';dropSide.value=side;dropDirectory.value=directory
}
function dragLeave(side:FilePaneId,event:DragEvent){if(event.relatedTarget instanceof Node&&(event.currentTarget as HTMLElement|null)?.contains(event.relatedTarget))return;if(dropSide.value===side)clearDrop()}
function drop(side:FilePaneId,event:DragEvent,directory:string|null=null){
 const data=event.dataTransfer,value=currentDrag(side)
 event.preventDefault();event.stopPropagation()
 const valid=Boolean(value&&data&&(data.getData(dragType)===value.token||value.native&&data.getData('text/plain')==='termdesk-drag:'+value.token))
 if(data&&!valid&&!data.types.includes(dragType)&&data.types.includes('Files')){const files=Array.from(data.files);clearDrag();if(files.length)void uploadDropped(side,directory,files);return}
 if(valid&&value?.native)api?.cancelRemoteDrag(value.token)
 clearDrag()
 if(valid&&value)void copyItems(value.side,value.items,directory)
}
function cancelDragKey(event:KeyboardEvent){if(event.key==='Escape')abortDrag()}
watch(()=>[props.active,props.connecting.left,props.connecting.right],()=>{const current=drag.value;if(!props.active||(current?.native?props.connecting[current.side]:props.connecting.left||props.connecting.right))abortDrag()},{flush:'sync'})
function report(side:FilePaneId,error:unknown){if(!disposed)panes.get(side)?.reportError(error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'文件操作失败')}
function trackQueued(id:string,request:TransferRequest,side:FilePaneId,recipient?:FilePaneId){
 requests.set(id,request);origins.set(id,side)
 if(recipient)recipients.set(id,recipient)
 if(!transfers.value.some(value=>value.id===id))transfers.value.push({id,session:request.session,...(request.direction==='remote-copy'?{targetSession:request.targetSession}:{}),direction:request.direction,name:request.name,total:0,done:0,state:'queued',message:'等待传输'})
 if(pendingFailures.delete(id)){const task=transfers.value.find(value=>value.id===id);if(task)report(side,new Error(task.name+'：'+(task.message||'文件传输失败')))}
 refreshCompletedTransfer(id)
}
function reserveNative(id:string){for(const counts of [submissions,nativeSubmissions])counts.set(id,(counts.get(id)||0)+1)}
function releaseNative(id:string,side:FilePaneId){
 for(const counts of [submissions,nativeSubmissions]){const count=(counts.get(id)||1)-1;if(count)counts.set(id,count);else counts.delete(id)}
 if(!nativeSubmissions.has(id))for(const taskId of pendingFailures){const task=transfers.value.find(value=>value.id===taskId);if(task?.session===id){pendingFailures.delete(taskId);report(side,new Error(task.name+'：'+(task.message||'文件传输失败')))}}
 releaseRetiredSessions()
}
function receiveNativeDrag(event:NativeDragEvent){
 if(disposed)return
 const source=nativeDrags.get(event.token);if(!source)return
 if(event.type==='transfer'){trackQueued(event.id,event.request,source.side);if(drag.value?.token===event.token)clearDrag()}
 else if(event.type==='error')report(source.side,new Error(event.message))
 // A native copy-end may precede the renderer's drop or Finder's write callback.
 else if(event.type==='end'){source.ended=true;if(event.cancelled&&drag.value?.token===event.token)clearDrag()}
 else if(event.type==='finished'){nativeDrags.delete(event.token);if(drag.value?.token===event.token)clearDrag();releaseNative(source.session,source.side)}
}
async function uploadDropped(side:FilePaneId,directory:string|null,files:File[]){
 const target=uploadDestination(side,directory);if(!target||!api||disposed)return
 const id=target.session;reserveNative(id)
 try{const result=await api.uploadDropped(id,target.path,files);if(disposed)return;for(const job of result.jobs)trackQueued(job.id,job.request,side,side);if(result.error)report(side,new Error(result.error))}
 catch(error){report(side,error)}
 finally{releaseNative(id,side)}
}
async function enqueue(request:TransferRequest,side:FilePaneId,recipient?:FilePaneId){
 if(!api||disposed)return
 const ids=transferSessions(request);for(const id of ids)submissions.set(id,(submissions.get(id)||0)+1)
 try{const task=await api.transfer(request);if(!disposed)trackQueued(task,request,side,recipient)}
 finally{for(const id of ids){const count=(submissions.get(id)||1)-1;if(count)submissions.set(id,count);else submissions.delete(id)}releaseRetiredSessions()}
}
async function copyItems(side:FilePaneId,items:FileItem[],directory:string|null=null){
 const source=endpoints[side],target=endpoints[opposite(side)];if(source.kind==='empty'||target.kind==='empty')return
 const targetPath=destinationPath(target,directory);if(targetPath===null||!canTransfer(side,targetPath))return
 const sourceKey=endpointKey(source),targetKey=endpointKey(target),names=new Set<string>()
 const targets=items.filter(item=>{if(names.has(item.name)||!['file','directory'].includes(item.kind)||!source.listing.items.some(value=>value.name===item.name&&value.kind===item.kind))return false;names.add(item.name);return true})
 if(source.kind==='rdp'||target.kind==='rdp'){if(targets.length)await copyRdp(side,targets,targetPath);return}
 try{for(const item of targets){if(disposed||endpointKey(endpoints[side])!==sourceKey||endpointKey(endpoints[opposite(side)])!==targetKey||destinationPath(endpoints[opposite(side)],directory)!==targetPath)return;if(source.kind==='remote'&&target.kind==='remote'){await enqueue({direction:'remote-copy',session:source.session,targetSession:target.session,sourceDir:source.listing.path,targetDir:targetPath,name:item.name},side,opposite(side))}else{const local=source.kind==='local'?source:target.kind==='local'?target:undefined,remote=source.kind==='remote'?source:target.kind==='remote'?target:undefined;if(!local||!remote)return;await enqueue({session:remote.session,direction:source.kind==='local'?'upload':'download',root:local.root.token,localDir:source.kind==='local'?local.listing.path:targetPath,remoteDir:source.kind==='local'?targetPath:remote.listing.path,name:item.name},side,opposite(side))}}}catch(error){report(side,error)}
}
async function cancel(task:Transfer){try{await api?.cancel(task.id)}catch(error){report(origins.get(task.id)||'right',error)}}
function refreshCompletedTransfer(id:string){
 if(refreshedTransfers.has(id)||transfers.value.find(task=>task.id===id)?.state!=='completed')return
 const request=requests.get(id),side=recipients.get(id);if(!request||!side)return
 refreshedTransfers.add(id)
 const endpoint=endpoints[side]
 const matches=request.direction==='remote-copy'?endpoint.kind==='remote'&&endpoint.session===request.targetSession&&endpoint.listing.path===request.targetDir:request.direction==='upload'?endpoint.kind==='remote'&&endpoint.session===request.session&&endpoint.listing.path===request.remoteDir:endpoint.kind==='local'&&endpoint.root.token===request.root&&endpoint.listing.path===request.localDir
 if(matches)panes.get(side)?.refresh()
}
function receiveTransfer(value:Transfer){
 if(disposed)return
 const now=performance.now();meter.observe(value,now);progressTime.value=now
 const index=transfers.value.findIndex(task=>task.id===value.id),previous=index<0?undefined:transfers.value[index].state
 if(index<0)transfers.value.push(value);else transfers.value[index]=value
 if(value.state==='failed'&&previous!=='failed'){if(!origins.has(value.id)&&nativeSubmissions.has(value.session))pendingFailures.add(value.id);else report(origins.get(value.id)||'right',new Error(value.name+'：'+(value.message||'文件传输失败')))}
 if(value.state==='completed'&&previous!=='completed')refreshCompletedTransfer(value.id)
 releaseRetiredSessions()
}
onMounted(async()=>{if(!api)return;stop=api.onTransfer(receiveTransfer);try{const values=await api.transfers();if(!disposed){const received=new Set(transfers.value.map(task=>task.id));for(const task of values)if(!received.has(task.id))meter.observe(task);transfers.value=[...new Map([...values,...transfers.value].map(value=>[value.id,value])).values()];progressTime.value=performance.now()}}catch(error){report('right',error)}})
onMounted(()=>{stopNative=api?.onNativeDrag?.(receiveNativeDrag)||(()=>{});nativeDragAvailable.value=api?.nativeDragAvailable?.()===true;document.addEventListener('dragend',htmlDragEnd);document.addEventListener('drop',clearDrag);document.addEventListener('keydown',cancelDragKey,true);window.addEventListener('blur',blurDrag)})
onBeforeUnmount(()=>{disposed=true;if(progressTimer!==undefined)clearInterval(progressTimer);meter.clear();for(const token of nativeDrags.keys())api?.cancelRemoteDrag(token);nativeDrags.clear();stop();stopNative();clearDrag();document.removeEventListener('dragend',htmlDragEnd);document.removeEventListener('drop',clearDrag);document.removeEventListener('keydown',cancelDragKey,true);window.removeEventListener('blur',blurDrag)})
function isEmpty(side:FilePaneId){return endpoints[side].kind==='empty'&&!props.connecting?.[side]&&!props.rdpPanes?.[side]}
defineExpose({selectRemote,selectLocal,prepareConnection,retireSession,isEmpty})
</script>
<template>
<section class="sftp-workspace" aria-label="SFTP 文件管理">
 <div class="sftp-panes">
  <SftpPane v-for="side in sides" @prepare-plugin="emit('preparePlugin',$event)" :key="side" :ref="value=>setPane(side,value)" :side="side" :rdp="rdpPanes?.[side]" :rdp-copying="!!rdpBusy[side]" :default-local="side==='left'" :active="active" :sessions="sessions" :hosts="hosts" :groups="groups" :connecting="Boolean(connecting[side])" :can-transfer="canTransfer(side)" :drop-active="dropSide===side" :drop-directory="dropSide===side?dropDirectory:null" :can-drag="canDrag(side)" :native-drag="nativeDragAvailable&&endpoints[side].kind==='remote'" :transfer-reason="transferReason(side)" :transfer-destination="transferDestination(side)" @connect-host="emit('connectHost',$event,side)" @select-session="emit('selectSession',$event,side)" @local="emit('local',side)" @close-target="emit('closeTarget',side)" @connection-target="emit('connectionTarget',$event,side)" @endpoint="updateEndpoint(side,$event)" @retire-session="retireSession" @transfer="copyItems(side,$event)" @drag-start="(event,items)=>startDrag(side,event,items)" @native-drag-start="(event,items)=>startNativeDrag(side,event,items)" @drag-end="htmlDragEnd" @drag-over="(event,directory)=>dragOver(side,event,directory)" @drag-leave="dragLeave(side,$event)" @drop="(event,directory)=>drop(side,event,directory)"/>
 </div>
 <section v-if="progressRows.length" class="sftp-transfer-overlay" aria-label="正在传输">
  <div v-for="row in progressRows" :key="row.task.id" class="sftp-transfer-progress">
   <Upload v-if="row.task.direction==='upload'" aria-label="上传"/><Copy v-else-if="row.task.direction==='remote-copy'" aria-label="远程复制"/><Download v-else aria-label="下载"/>
   <div class="sftp-transfer-detail">
    <strong :title="row.task.name">{{row.task.name}}</strong>
    <span v-if="row.task.state==='queued'">等待传输</span>
    <span v-else>{{transferSize(row.done)}} / {{row.total?transferSize(row.total):'计算大小中'}}<template v-if="row.speed">，{{transferSize(row.speed)}}/s<template v-if="row.remaining!==null">，剩余{{transferRemaining(row.remaining)}}</template></template><template v-else> · {{row.task.message}}</template></span>
   </div>
   <span v-if="row.percent!==undefined" class="sftp-transfer-percent" aria-hidden="true">{{Math.floor(row.percent)}}%</span>
   <progress :value.attr="row.percent" max="100" :aria-label="row.task.name+' 传输进度'"/>
   <Button variant="ghost" size="sm" :disabled="row.task.message==='正在取消'" :aria-label="'取消 '+row.task.name+' 传输'" @click="cancel(row.task)">{{row.task.message==='正在取消'?'取消中…':'取消'}}</Button>
  </div>
 </section>
</section>
</template>
<style scoped>
.sftp-workspace{position:relative;min-width:0;font-family:var(--sftp-font-family,inherit);color:var(--sftp-foreground,var(--foreground));background:var(--sftp-background,var(--background))}
.sftp-transfer-overlay{position:absolute;z-index:20;inset:auto 8px 8px;max-height:min(180px,30%);overflow:auto;scrollbar-width:thin;border:1px solid var(--sftp-border,var(--border));border-radius:8px;background:var(--sftp-surface,var(--surface));box-shadow:0 -3px 16px #0002}
.sftp-transfer-progress{display:flex;align-items:center;gap:12px;min-height:42px;padding:6px 12px;font-size:12px;color:var(--sftp-muted-foreground,var(--muted-foreground))}
.sftp-transfer-progress+.sftp-transfer-progress{border-top:1px solid var(--sftp-border,var(--border))}
.sftp-transfer-progress>svg{width:18px;height:18px;flex-shrink:0;color:var(--sftp-foreground,var(--foreground))}
.sftp-transfer-detail{display:flex;align-items:center;gap:10px;flex:1;min-width:0;overflow:hidden}
.sftp-transfer-detail>strong{font-weight:500;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--sftp-foreground,var(--foreground))}
.sftp-transfer-detail>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.sftp-transfer-percent{min-width:4ch;text-align:right;font-variant-numeric:tabular-nums;color:var(--sftp-foreground,var(--foreground))}
.sftp-transfer-progress>progress{width:clamp(100px,22vw,300px);height:6px;flex-shrink:0;accent-color:var(--sftp-selection,var(--primary))}
.sftp-transfer-progress>progress[value]{appearance:none;border:0;border-radius:3px;overflow:hidden}
.sftp-transfer-progress>progress[value]::-webkit-progress-bar{background:var(--sftp-border,var(--border))}
.sftp-transfer-progress>progress[value]::-webkit-progress-value{background:var(--sftp-selection,var(--primary))}
.sftp-transfer-progress>.button{flex-shrink:0;min-height:28px;height:28px;padding:0 8px;color:var(--sftp-foreground,var(--foreground))}
@media(max-width:1000px){.sftp-transfer-detail{display:block}.sftp-transfer-detail>strong,.sftp-transfer-detail>span{display:block;max-width:100%}.sftp-transfer-detail>span{margin-top:2px;font-size:11px}}
@media(max-width:540px){.sftp-transfer-progress{gap:8px;padding-inline:8px}.sftp-transfer-progress>progress{width:72px}.sftp-transfer-overlay{inset-inline:4px;bottom:4px}}
</style>
