import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { isAbsolute, posix } from 'node:path'
import type { NativeDragEvent, NativeDragItem, Transfer, TransferRequest } from '../shared/files'

export type FinderDragEvent = NativeDragEvent
export type FinderDragBridgeEvent =
 | { type: 'write'; token: string; itemId: string; destination: string }
 | { type: 'end'; token: string; cancelled: boolean }
export interface FinderDragBridge {
 startDrag(handle:Buffer,items:{id:string;name:string;directory:boolean}[],token:string,onEvent:(event:FinderDragBridgeEvent)=>void):void
 complete(itemId:string,error?:string):void
 cancel(token:string):void
}
export interface FinderDragFiles {
 enqueuePromisedDownload(session:string,remoteDir:string,name:string,destination:string,kind:NativeDragItem['kind']):Promise<{id:string;request:TransferRequest}>
 waitForTransfer(id:string):Promise<Transfer>
 cancel(id:string):void
}
interface DragItem extends NativeDragItem { id:string;state:'pending'|'writing'|'complete';jobId?:string;settled:boolean }
interface DragBatch { token:string;session:string;sourceDir:string;items:Map<string,DragItem>;ended:boolean;cancelled:boolean;endSent:boolean;timer?:ReturnType<typeof setTimeout> }
interface FinderDragOptions { bridge:FinderDragBridge;files:FinderDragFiles;nativeHandle:()=>Buffer;verifySession:(id:string)=>void;notify:(event:FinderDragEvent)=>void;trace?:(stage:string,token:string)=>void }
const PROMISE_GRACE_MS=30_000
const fallback='无法下载到 Finder，请检查连接和目标目录权限'
function safeMessage(error:unknown){
 const value=error instanceof Error?error.message:typeof error==='string'?error:''
 if(error&&typeof error==='object'&&('code'in error||'path'in error||'syscall'in error))return fallback
 return value&&value.length<=240&&!/[\\/\x00-\x1f]/.test(value)?value:fallback
}

export function loadFinderDragBridge(paths:string[],platform=process.platform):FinderDragBridge|null {
 if(platform!=='darwin')return null
 const require=createRequire(import.meta.url)
 for(const path of paths){
  if(typeof path!=='string'||!isAbsolute(path)||!path.endsWith('.node'))continue
  try{const bridge=require(path) as Partial<FinderDragBridge>;if(typeof bridge.startDrag==='function'&&typeof bridge.complete==='function'&&typeof bridge.cancel==='function')return bridge as FinderDragBridge}catch{/* An absent or incompatible optional native bridge is unavailable. */}
 }
 return null
}

export class FinderDragController {
 private batches=new Map<string,DragBatch>()
 private disposed=false
 constructor(private options:FinderDragOptions){}
 start(token:string,session:string,sourceDir:string,items:NativeDragItem[]):void {
  if(this.disposed)throw new Error('窗口已关闭')
  if(typeof token!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(token)||this.batches.has(token))throw new Error('拖拽引用无效')
  if(typeof session!=='string'||!session||session.length>256||/[\x00-\x1f]/.test(session))throw new Error('连接引用无效')
  if(typeof sourceDir!=='string'||!posix.isAbsolute(sourceDir)||sourceDir.length>4096||/[\x00-\x1f]/.test(sourceDir)||sourceDir.split('/').includes('..'))throw new Error('远程目录路径无效')
  if(!Array.isArray(items)||!items.length||items.length>200)throw new Error('每次最多拖出 200 个文件或目录')
  const names=new Set<string>(),snapshots:DragItem[]=[]
  for(const item of items){
   if(!item||!['file','directory'].includes(item.kind)||typeof item.name!=='string'||!item.name||item.name.length>255||item.name==='.'||item.name==='..'||/[\\/\x00-\x1f\x7f]/.test(item.name)||names.has(item.name))throw new Error('拖出文件名称或类型无效')
   names.add(item.name);snapshots.push({id:randomUUID(),name:item.name,kind:item.kind,state:'pending',settled:false})
  }
  this.options.verifySession(session)
  const handle=this.options.nativeHandle();if(!Buffer.isBuffer(handle)||!handle.length)throw new Error('窗口已关闭')
  const batch:DragBatch={token,session,sourceDir:posix.normalize(sourceDir),items:new Map(snapshots.map(item=>[item.id,item])),ended:false,cancelled:false,endSent:false}
  this.batches.set(token,batch)
  try{this.options.bridge.startDrag(handle,snapshots.map(item=>({id:item.id,name:item.name,directory:item.kind==='directory'})),token,event=>this.receive(batch,event))}
  catch(error){this.notify({type:'error',token,message:safeMessage(error)});this.cancel(token)}
 }
 cancel(token:string):void {
  const batch=this.batches.get(token);if(!batch||batch.cancelled)return
  batch.cancelled=true;batch.ended=true;this.clearTimer(batch)
  this.end(batch,true)
  for(const item of batch.items.values()){
   if(item.jobId)try{this.options.files.cancel(item.jobId)}catch{/* Window/session cleanup may have already removed the job. */}
   this.complete(batch,item,'已取消')
   if(item.state==='pending')item.state='complete'
  }
  try{this.options.bridge.cancel(token)}catch{/* Native teardown must not prevent task cancellation. */}
  this.progress(batch)
 }
 cancelSession(session:string):void {for(const batch of [...this.batches.values()])if(batch.session===session)this.cancel(batch.token)}
 dispose():void {if(this.disposed)return;this.disposed=true;for(const token of [...this.batches.keys()])this.cancel(token)}
 private notify(event:FinderDragEvent){if(!this.disposed)try{this.options.notify(event)}catch{/* A disappearing renderer must not strand native promises. */}}
 private end(batch:DragBatch,cancelled:boolean){if(!batch.endSent){batch.endSent=true;this.notify({type:'end',token:batch.token,cancelled})}}
 private receive(batch:DragBatch,event:FinderDragBridgeEvent){
  if(this.batches.get(batch.token)!==batch||event.token!==batch.token)return
  if(event.type==='end'){
   if(event.cancelled){this.cancel(batch.token);return}
   if(batch.ended)return
   batch.ended=true;this.end(batch,false);this.progress(batch);return
  }
  if(event.type!=='write')return
  this.options.trace?.('promise-write',batch.token)
  const item=batch.items.get(event.itemId)
  if(!item||item.state!=='pending')return
  if(batch.cancelled){this.complete(batch,item,'已取消');return}
  item.state='writing';this.clearTimer(batch);void this.write(batch,item,event.destination)
 }
 private complete(batch:DragBatch,item:DragItem,error?:string){
  if(item.settled)return
  item.settled=true
  try{this.options.bridge.complete(item.id,error)}catch{if(!batch.cancelled)this.notify({type:'error',token:batch.token,message:'无法完成 Finder 拖放，请重试'})}
 }
 private async write(batch:DragBatch,item:DragItem,destination:string){
  try{
   if(typeof destination!=='string'||!isAbsolute(destination)||destination.length>4096||destination.includes('\0'))throw new Error('Finder 目标路径无效')
   this.options.verifySession(batch.session)
   const job=await this.options.files.enqueuePromisedDownload(batch.session,batch.sourceDir,item.name,destination,item.kind)
   item.jobId=job.id;this.notify({type:'transfer',token:batch.token,id:job.id,request:job.request})
   if(batch.cancelled)try{this.options.files.cancel(job.id)}catch{/* A terminal job needs no further cancellation. */}
   const task=await this.options.files.waitForTransfer(job.id)
   if(batch.cancelled){this.complete(batch,item,'已取消');return}
   if(task.state==='completed')this.complete(batch,item)
   else{const message=task.state==='cancelled'?'已取消':safeMessage(task.message);this.complete(batch,item,message);if(task.state!=='cancelled')this.notify({type:'error',token:batch.token,message})}
  }catch(error){this.complete(batch,item,batch.cancelled?'已取消':safeMessage(error));if(!batch.cancelled)this.notify({type:'error',token:batch.token,message:safeMessage(error)})}
  finally{item.state='complete';this.progress(batch)}
 }
 private clearTimer(batch:DragBatch){if(batch.timer){clearTimeout(batch.timer);batch.timer=undefined}}
 private progress(batch:DragBatch){
  if(this.batches.get(batch.token)!==batch)return
  this.clearTimer(batch)
  if(!batch.ended||[...batch.items.values()].some(item=>item.state==='writing'))return
  if([...batch.items.values()].every(item=>item.state==='complete')){this.finish(batch);return}
  batch.timer=setTimeout(()=>{
   if(this.batches.get(batch.token)!==batch)return
   for(const item of batch.items.values())if(item.state==='pending'){this.complete(batch,item,'拖拽已结束');item.state='complete'}
   this.finish(batch)
  },PROMISE_GRACE_MS)
  batch.timer.unref?.()
 }
 private finish(batch:DragBatch){
  if(this.batches.get(batch.token)!==batch)return
  this.batches.delete(batch.token);this.clearTimer(batch)
  try{this.options.bridge.cancel(batch.token)}catch{/* All consumer completions are already settled. */}
  this.notify({type:'finished',token:batch.token})
 }
}
