import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, realpath, readdir, stat, rename, unlink, link, mkdtemp, rm } from 'node:fs/promises'
import { posix, basename, dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { performance } from 'node:perf_hooks'
import { Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SFTPWrapper, Stats } from 'ssh2'
import type { DroppedUploadResult, FileItem, Listing, LocalFolder, LocalNavigation, Transfer, TransferRequest } from '../shared/files'
import { transferSessions } from '../shared/files'
import { transferDirectory, DirectoryTransferError } from './directoryTransfer'
import { transferRemote } from './remoteTransfer'
import { localAccess, reserveFileAccess, type FileAccess } from './fileAccess'
import { localPathKey, sameLocalPath } from './localPaths'
export function fileName(value: unknown): string {
 if(typeof value!=='string'||!value||value.length>255||value==='.'||value==='..'||/[\\/\x00-\x1f]/.test(value))throw new Error('文件名称无效')
 return value
}
export function localFileName(value:unknown,platform=process.platform):string{const name=fileName(value);if(platform==='win32'&&(/[<>:"|?*]/.test(name)||/[. ]$/.test(name)||/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)))throw new Error('此文件名不适用于 Windows');return name}
export function remotePath(value:unknown):string {if(typeof value!=='string'||!value||value.length>4096||value.includes('\0'))throw new Error('远程路径无效');return posix.normalize(value)}
export function localRelative(value:unknown):string {if(typeof value!=='string'||value.length>4096||isAbsolute(value)||value.includes('\0')||value.split(/[\\/]/).includes('..'))throw new Error('本地路径无效');return value}
export function localHomeDirectory(fallback:()=>string,accountHome:()=>string=()=>userInfo().homedir):string{
 let home:string|undefined
 try{home=accountHome()}catch{/* The platform account database may be unavailable. */}
 if(typeof home==='string'&&home.length<=4096&&isAbsolute(home)&&!home.includes('\0'))return resolve(home)
 const value=fallback();if(typeof value!=='string'||value.length>4096||!isAbsolute(value)||value.includes('\0'))throw new Error('无法定位本机用户主目录')
 return resolve(value)
}
export function localAncestorPath(base:string,levels:number,parent:(path:string)=>string=dirname):string{
 if(!Number.isSafeInteger(levels)||levels<1||levels>2048)throw new Error('上级目录层数无效')
 let path=base
 for(let level=0;level<levels;level++){const next=parent(path);if(next===path)throw new Error('本机路径没有更多上级目录');path=next}
 return path
}
const kind=(s:{isDirectory():boolean;isFile():boolean;isSymbolicLink():boolean}):FileItem['kind']=>s.isSymbolicLink()?'symlink':s.isDirectory()?'directory':s.isFile()?'file':'other'
export function formatFilePermissions(value:unknown,type:FileItem['kind']):string|undefined{
 if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>0xffff)return undefined
 const prefix=type==='directory'?'d':type==='symlink'?'l':type==='file'?'-':({[0o010000]:'p',[0o020000]:'c',[0o060000]:'b',[0o140000]:'s'} as Record<number,string>)[value&0o170000]||'?'
 const permissions=[0o400,0o200,0o100,0o40,0o20,0o10,0o4,0o2,0o1].map((bit,index)=>value&bit?'rwx'[index%3]:'-')
 for(const [index,bit,enabled,disabled] of [[2,0o4000,'s','S'],[5,0o2000,'s','S'],[8,0o1000,'t','T']] as const)if(value&bit)permissions[index]=permissions[index]==='x'?enabled:disabled
 return prefix+permissions.join('')
}
function callback<T>(work:(done:(error:Error|undefined|null,result:T)=>void)=>void):Promise<T>{return new Promise((yes,no)=>{work((error,result)=>error?no(error):yes(result))})}
function operation(work:(done:(error?:Error|null)=>void)=>void):Promise<void>{return new Promise((yes,no)=>work(error=>error?no(error):yes()))}
const disconnected=(error:unknown,code:unknown)=>code===6||code===7||code==='ECONNRESET'||code==='EPIPE'||(error instanceof Error&&error.message==='No response from server')
const message=(error:unknown)=>{const code=(error as {code?:string|number})?.code;return disconnected(error,code)?'SFTP 连接已断开，请重新连接':code===3||code==='EACCES'||code==='EPERM'?'没有权限':code===2||code==='ENOENT'?'文件或目录不存在':code==='ENOSPC'?'本地磁盘空间不足':code===8?'服务器不支持此操作，原文件未被覆盖':'文件操作失败，请检查连接、权限或同名文件'}
function directoryReadError(path:string,error:unknown):Error{
 const code=(error as {code?:unknown}|null)?.code
 let reason:string
 if(code===3||code==='EACCES'||code==='EPERM')reason='没有列出此目录的权限'
 else if(code===2||code==='ENOENT')reason='目录不存在'
 else if(disconnected(error,code))reason='SFTP 连接已断开，请重新连接'
 else if(code==='ENOTDIR')reason='目标不是目录'
 else reason=typeof code==='number'?'服务器返回 SFTP 状态码 '+code:'服务器未能读取目录'
 return new Error('无法打开 '+path+'：'+reason)
}
export function createTransferProgress(transfer:Pick<Transfer,'done'|'total'>,publish:()=>void,now:()=>number=()=>performance.now()){
 let lastTime:number|undefined,lastDone:number|undefined,lastTotal:number|undefined
 return(done:number,total:number)=>{
  if(!Number.isSafeInteger(done)||!Number.isSafeInteger(total)||done<0||total<0)throw new Error('文件大小无效')
  if(done>total)throw new Error('源文件在传输期间发生变化')
  transfer.done=done;transfer.total=total
  const time=now()
  if(lastTime===undefined||total!==lastTotal||done===total&&done!==lastDone||time-lastTime>=150){lastTime=time;lastDone=done;lastTotal=total;publish()}
 }
}
interface Job { release:()=>void; transfer:Transfer; request:TransferRequest; controller:AbortController }
interface PromisedTarget {parent:string;localName:string;name:string;session:string;remoteDir:string;kind:'file'|'directory'}
export const REMOTE_OPEN_MAX_BYTES=20*1024*1024
export class FileService {
 private roots=new Map<string,string>()
 private droppedSources=new Map<string,{parent:string;name:string}>()
 private promisedTargets=new Map<string,PromisedTarget>()
 private sessionRevisions=new Map<string,number>()
 private rootRevision=0
 private defaultFolder?:LocalFolder
 private defaultFolderTask?:Promise<LocalFolder>
 private openedDirectory?:string
 private openedDirectoryTask?:Promise<string>
 private openedFiles=new Set<string>()
 private openOperations=new Map<AbortController,string>()
 private openTasks=new Set<Promise<string>>()
 private openRevision=0
 private openCleanup?:Promise<void>
 private jobs=new Map<string,Job>()
 private rdpCopies=new Map<string,{transfer:Transfer;controller:AbortController}>()
 private transferWaiters=new Map<string,Set<(transfer:Transfer)=>void>>()
 private running=0
 constructor(private sftp:(session:string)=>Promise<SFTPWrapper>,private emit:(transfer:Transfer)=>void,private confirm:(message:string,detail:string)=>Promise<boolean>,private temporaryRoot=tmpdir(),private sameServer?:(source:string,target:string)=>boolean,private serverId:(session:string)=>string=id=>id){}
 private remoteAccess(session:string,path:string,write:boolean):FileAccess{return{store:'sftp:'+this.serverId(session),path:posix.normalize(path),write}}
 async authorize(path:string):Promise<LocalFolder>{const canonical=await realpath(path);if(!(await stat(canonical)).isDirectory())throw new Error('请选择目录');if(this.roots.size>=32)this.roots.delete(this.roots.keys().next().value!);const token=randomUUID();this.roots.set(token,canonical);return{token,label:canonical}}
 async defaultLocal(path:string):Promise<LocalFolder>{
  if(this.defaultFolder&&this.roots.has(this.defaultFolder.token))return{...this.defaultFolder}
  if(!this.defaultFolderTask){const revision=this.rootRevision;this.defaultFolderTask=this.authorize(path).then(folder=>{if(revision!==this.rootRevision){this.roots.delete(folder.token);throw new Error('本地目录授权已失效，请重新选择')}this.defaultFolder=folder;return folder}).finally(()=>{if(revision===this.rootRevision)this.defaultFolderTask=undefined})}
  return{...await this.defaultFolderTask}
 }
 async localAncestor(root:string,levels:number):Promise<LocalNavigation>{
  const base=this.roots.get(root),revision=this.rootRevision;if(!base)throw new Error('本地目录授权已失效，请重新选择')
  let created:string|undefined
  const valid=()=>{if(revision!==this.rootRevision||this.roots.get(root)!==base)throw new Error('本地目录授权已失效，请重新选择')}
  const current=async()=>{valid();const attrs=await lstat(base);if(attrs.isSymbolicLink()||!attrs.isDirectory()||!sameLocalPath(await realpath(base),base))throw new Error('本机授权目录路径已改变，请重新选择');valid()}
  try{
   const target=localAncestorPath(base,levels);await current()
   if(!sameLocalPath(await realpath(target),target))throw new Error('本机上级目录路径已改变，请重新选择');valid()
   let token=[...this.roots].find(([,path])=>sameLocalPath(path,target))?.[0]
   if(!token){if(this.roots.size>=32)throw new Error('本机目录授权已达上限，请重新选择目录');token=randomUUID();this.roots.set(token,target);created=token}
   const listing=await this.localList(token,'');await current()
   const canonical=await realpath(target);valid();if(!sameLocalPath(this.roots.get(token)||'',target)||!sameLocalPath(canonical,target))throw new Error('本机上级目录授权已失效，请重新选择')
   return{root:{token,label:target},listing}
  }catch(error){if(created)this.roots.delete(created);const details=error as {code?:unknown;path?:unknown;syscall?:unknown}|null,systemError=Boolean(details&&(details.code!==undefined||details.path!==undefined||details.syscall!==undefined));throw new Error(!systemError&&error instanceof Error?error.message:message(error))}
 }
 async directory(root:string,path:string){const base=this.roots.get(root);if(!base)throw new Error('本地目录授权已失效，请重新选择');localRelative(path);const dir=await realpath(resolve(base,path));const rel=relative(base,dir);if(rel.startsWith('..')||isAbsolute(rel))throw new Error('路径超出授权目录');if(!(await stat(dir)).isDirectory())throw new Error('本地路径不是目录');return dir}
 private async localTransferDirectory(request:Exclude<TransferRequest,{direction:'remote-copy'}>){
  const target=this.promisedTargets.get(request.root)
  if(target){
   if(request.direction!=='download'||request.localDir!==''||request.name!==target.name||(request.localName??request.name)!==target.localName||request.session!==target.session||request.remoteDir!==target.remoteDir)throw new Error('Finder 下载授权仅允许接收所选项目到指定位置')
   return this.promisedTargetDirectory(target)
  }
  const source=this.droppedSources.get(request.root)
  if(!source)return this.directory(request.root,request.localDir)
  if(request.direction!=='upload'||request.localDir!==''||request.name!==source.name)throw new Error('拖入文件授权仅允许上传所选项目')
  if(!sameLocalPath(await realpath(source.parent),source.parent))throw new Error('拖入文件的父目录已改变')
  const path=join(source.parent,source.name),attrs=await lstat(path)
  if(attrs.isSymbolicLink()||!attrs.isFile()&&!attrs.isDirectory())throw new Error('拖入项目仅支持普通文件或目录，不跟随符号链接')
  if(!sameLocalPath(await realpath(path),path))throw new Error('拖入文件路径已改变')
  return source.parent
 }
 private async promisedTargetDirectory(target:PromisedTarget){
  if(!sameLocalPath(await realpath(target.parent),target.parent)||!(await lstat(target.parent)).isDirectory())throw new Error('Finder 目标目录已改变')
  const path=join(target.parent,target.localName)
  try{const attrs=await lstat(path);if(attrs.isSymbolicLink()||(target.kind==='directory'?!attrs.isDirectory():!attrs.isFile()))throw new Error('Finder 目标不是所需的普通文件或目录，不跟随符号链接');if(!sameLocalPath(await realpath(path),path))throw new Error('Finder 目标路径已改变')}catch(error){if((error as NodeJS.ErrnoException)?.code!=='ENOENT')throw error}
  return target.parent
 }
 private releaseTransferRoot(root:string){if(![...this.jobs.values()].some(job=>job.request.direction!=='remote-copy'&&job.request.root===root)){this.droppedSources.delete(root);this.promisedTargets.delete(root)}}
 async localList(root:string,path:string):Promise<Listing>{try{const dir=await this.directory(root,path);const entries=await readdir(dir,{withFileTypes:true});if(entries.length>20000)throw new Error('目录超过 20000 项，请选择更小的目录');const items:FileItem[]=[];for(const entry of entries){try{fileName(entry.name);const s=await lstat(join(dir,entry.name));const type=kind(s);items.push({name:entry.name,kind:type,size:s.size,modified:s.mtimeMs,permissions:formatFilePermissions(s.mode,type)})}catch{/* Concurrently removed or unrepresentable entries are omitted. */}}return{path:localRelative(path),items}}catch(error){if(error instanceof Error&&/授权|路径|超过/.test(error.message))throw error;throw new Error(message(error))}}
 async remoteList(session:string,path:string):Promise<Listing>{
  const requested=remotePath(path),s=await this.sftp(session)
  let directory=requested
  try{directory=await callback<string>(done=>s.realpath(requested,done))}
  catch(error){
   // Some SFTP servers allow OPENDIR on an absolute path but reject REALPATH.
   const code=(error as {code?:unknown}|null)?.code
   if(!posix.isAbsolute(requested)||(code!==4&&code!==8))throw directoryReadError(requested,error)
  }
  const entries=await callback<import('ssh2').FileEntryWithStats[]>(done=>s.readdir(directory,done))
   .catch(error=>{throw directoryReadError(directory,error)})
  if(entries.length>20000)throw new Error('目录超过 20000 项，请输入更具体的路径')
  return{path:posix.normalize(directory).replace(/\/+$/,'')||'/',items:entries.flatMap(entry=>{
   try{fileName(entry.filename);const type=kind(entry.attrs);return[{name:entry.filename,kind:type,size:entry.attrs.size,modified:entry.attrs.mtime*1000,permissions:formatFilePermissions(entry.attrs.mode,type)}]}
   catch{return[]}
  })}
 }
 async chmod(session:string,path:string,mode:number,target?:string):Promise<boolean>{
  if(!Number.isInteger(mode)||mode<0||mode>0o7777)throw new Error('权限必须是 0000–7777 范围内的八进制模式')
  path=remotePath(path);if(path==='/'||path==='.'||path==='..')throw new Error('不能修改根目录权限')
  const s=await this.sftp(session)
  try{const attrs=await callback<Stats>(done=>s.lstat(path,done));if(attrs.isSymbolicLink())throw new Error('不能修改符号链接权限');if(!attrs.isFile()&&!attrs.isDirectory())throw new Error('仅支持修改普通文件或目录权限')
   if(!await this.confirm('更改远程权限？',`${target||'SSH 会话 '+session}\n${path}\n权限：${mode.toString(8).padStart(4,'0')}`))return false
   const current=await callback<Stats>(done=>s.lstat(path,done));if(current.isSymbolicLink())throw new Error('不能修改符号链接权限');if(!current.isFile()&&!current.isDirectory())throw new Error('仅支持修改普通文件或目录权限')
   if(current.isFile()!==attrs.isFile())throw new Error('目标类型已变化，请刷新后重试')
   await operation(done=>s.chmod(path,mode,done));return true
  }catch(error){throw new Error(error instanceof Error&&/符号链接|普通文件|目标类型已变化/.test(error.message)?error.message:message(error))}
 }
 async previewText(session:string,path:string):Promise<string>{
  const limit=1024*1024
  path=remotePath(path)
  if(this.openOperations.size>=4)throw new Error('正在读取多个文件，请稍后重试')
  const controller=new AbortController()
  this.openOperations.set(controller,session)
  try{
   const sftp=await this.sftp(session)
   controller.signal.throwIfAborted()
   const attrs=await callback<Stats>(done=>sftp.lstat(path,done))
   controller.signal.throwIfAborted()
   if(!attrs.isFile()||attrs.isSymbolicLink())throw new Error('仅可预览普通配置文件')
   const sizeError='配置文件超过 1 MiB，无法预览'
   if(!Number.isSafeInteger(attrs.size)||attrs.size<0||attrs.size>limit)throw new Error(sizeError)
   const chunks:Buffer[]=[]
   let size=0
   await pipeline(sftp.createReadStream(path),new Writable({write(chunk:Buffer,_encoding,done){
    size+=chunk.length
    if(size>limit){done(new Error(sizeError));return}
    chunks.push(chunk);done()
   }}),{signal:controller.signal})
   const content=Buffer.concat(chunks)
   if(content.includes(0))throw new Error('配置文件不是 UTF-8 文本')
   try{return new TextDecoder('utf-8',{fatal:true}).decode(content)}
   catch{throw new Error('配置文件不是 UTF-8 文本')}
  }catch(error){
   if(controller.signal.aborted)throw new Error('配置预览已取消')
   if(error instanceof Error&&/配置文件/.test(error.message))throw error
   throw new Error(message(error))
  }finally{this.openOperations.delete(controller)}
 }
 async prepareRemoteFile(session:string,path:string):Promise<string>{
  const revision=this.openRevision
  if(this.openCleanup)await this.openCleanup
  if(revision!==this.openRevision)throw new Error('已取消打开远程文件')
  if(this.openedFiles.size>=32||this.openOperations.size>=4)throw new Error('本次打开的文件副本较多，请关闭应用后重试')
  const controller=new AbortController();this.openOperations.set(controller,session)
  const task=this.copyRemoteFile(session,path,controller.signal).finally(()=>{this.openOperations.delete(controller);this.openTasks.delete(task)})
  this.openTasks.add(task);return task
 }
 private async copyRemoteFile(session:string,path:string,signal:AbortSignal):Promise<string>{let local:string|undefined
  try{path=remotePath(path);if(path==='/'||path==='.'||path==='..')throw new Error('仅支持打开远程普通文件')
   const s=await this.sftp(session);signal.throwIfAborted();const attrs=await callback<Stats>(done=>s.lstat(path,done));signal.throwIfAborted()
   if(!attrs.isFile()||attrs.isSymbolicLink())throw new Error('仅支持打开远程普通文件，不跟随符号链接')
   if(!Number.isFinite(attrs.size)||attrs.size<0||attrs.size>REMOTE_OPEN_MAX_BYTES)throw new Error('打开文件最大支持 20 MiB，请使用下载')
   if(!this.openedDirectoryTask)this.openedDirectoryTask=mkdtemp(join(this.temporaryRoot,'termdesk-open-')).then(dir=>{this.openedDirectory=dir;return dir})
   const directory=await this.openedDirectoryTask;signal.throwIfAborted();const extension=posix.extname(path),suffix=/^\.[a-z0-9]{1,16}$/i.test(extension)?extension:''
   local=join(directory,'remote-'+randomUUID()+suffix);this.openedFiles.add(local);let bytes=0
   const limit=new Transform({transform(chunk:Buffer,_encoding,done){bytes+=chunk.length;done(bytes>REMOTE_OPEN_MAX_BYTES?new Error('打开文件最大支持 20 MiB，请使用下载'):undefined,chunk)}})
   await pipeline(s.createReadStream(path),limit,createWriteStream(local,{flags:'wx',mode:0o600}),{signal});signal.throwIfAborted();return local
  }catch(error){if(local)await this.releaseRemoteFile(local).catch(()=>{});throw new Error(signal.aborted?'已取消打开远程文件':error instanceof Error&&/普通文件|符号链接|20 MiB|远程路径/.test(error.message)?error.message:message(error))}
 }
 async releaseRemoteFile(path:string):Promise<void>{if(!this.openedFiles.has(path))return;await rm(path,{force:true});this.openedFiles.delete(path)}
 cleanupRemoteFiles():Promise<void>{
  if(this.openCleanup)return this.openCleanup
  this.openRevision++;for(const controller of this.openOperations.keys())controller.abort()
  const task=(async()=>{await Promise.allSettled([...this.openTasks]);await this.openedDirectoryTask?.catch(()=>{});if(this.openedDirectory)await rm(this.openedDirectory,{recursive:true,force:true});this.openedFiles.clear();this.openedDirectory=undefined;this.openedDirectoryTask=undefined})().finally(()=>{if(this.openCleanup===task)this.openCleanup=undefined})
  this.openCleanup=task;return task
 }
 async mutate(session:string,action:'mkdir'|'rename'|'delete',path:string,name?:string){const s=await this.sftp(session);path=remotePath(path)
  const target=action==='rename'?posix.join(posix.dirname(path),fileName(name)):action==='mkdir'?posix.join(path,fileName(name)):path
  const paths=[this.remoteAccess(session,target,true)]
  if(action==='rename')paths.push(this.remoteAccess(session,path,true))
  const release=reserveFileAccess(paths)
  try{
  if(action==='mkdir'){await operation(done=>s.mkdir(posix.join(path,fileName(name)),done));return true}
  if(path==='/'||path==='.'||path==='..')throw new Error('不能修改根目录')
  const attrs=await callback<Stats>(done=>s.lstat(path,done))
  if(action==='rename'){const target=posix.join(posix.dirname(path),fileName(name));if(target===path)return true;try{await callback<Stats>(done=>s.lstat(target,done));throw new Error('目标名称已存在')}catch(error){if((error as {code?:number}).code!==2)throw error}await operation(done=>s.rename(path,target,done));return true}
  if(!await this.confirm('删除远程项目？',path+'\n此操作不可撤销；目录仅允许删除空目录。'))return false
  if(attrs.isDirectory()&&!attrs.isSymbolicLink())await operation(done=>s.rmdir(path,done));else await operation(done=>s.unlink(path,done));return true
 }catch(error){throw new Error(error instanceof Error&&/根目录|已存在|名称/.test(error.message)?error.message:message(error))}finally{release()}}
 list(){return [...this.jobs.values(),...this.rdpCopies.values()].map(job=>({...job.transfer}))}
 async trackRdpCopy(session:string,direction:'upload'|'download',name:string,
  run:(signal:AbortSignal,onProgress:(file:string,done:number,total:number)=>void)=>Promise<void>){
  const transfer:Transfer={id:randomUUID(),session,direction,name,total:0,done:0,state:'running',message:'正在准备传输'}
  const controller=new AbortController()
  const publish=()=>this.emit({...transfer})
  let progress=createTransferProgress(transfer,publish)
  this.rdpCopies.set(transfer.id,{transfer,controller})
  try{
   publish()
   await run(controller.signal,(file,done,total)=>{
    if(controller.signal.aborted)return
    if(file!==transfer.name){transfer.name=file;progress=createTransferProgress(transfer,publish)}
    transfer.message='正在传输'
    progress(done,total)
   })
   transfer.state='completed';transfer.message='传输完成'
   return true
  }catch(error){
   transfer.state=controller.signal.aborted?'cancelled':'failed'
   transfer.message=controller.signal.aborted?'已取消':error instanceof Error?error.message:'RDP 文件传输失败'
   return false
  }finally{this.rdpCopies.delete(transfer.id);publish()}
 }
 private publish(job:Job){this.emit({...job.transfer});if(['completed','cancelled','failed'].includes(job.transfer.state)){const waiters=this.transferWaiters.get(job.transfer.id);this.transferWaiters.delete(job.transfer.id);for(const finish of waiters||[])finish({...job.transfer})}}
 waitForTransfer(id:string):Promise<Transfer>{const job=this.jobs.get(id);if(!job)return Promise.reject(new Error('传输任务不存在'));if(['completed','cancelled','failed'].includes(job.transfer.state))return Promise.resolve({...job.transfer});return new Promise(resolve=>{const waiters=this.transferWaiters.get(id)||new Set();waiters.add(resolve);this.transferWaiters.set(id,waiters)})}
 async enqueuePromisedDownload(session:string,remoteDir:string,name:string,destination:string,kind:'file'|'directory'):Promise<{id:string;request:TransferRequest}>{
  const revision=this.rootRevision,sessionRevision=this.sessionRevisions.get(session)||0
  const current=()=>{if(revision!==this.rootRevision)throw new Error('文件窗口已关闭或能力已失效');if(sessionRevision!==(this.sessionRevisions.get(session)||0))throw new Error('连接已关闭，传输未提交')}
  let root:string|undefined
  try{
   if(typeof session!=='string'||!session||session.length>256||/[\x00-\x1f]/.test(session))throw new Error('连接引用无效')
   const sourceDir=remotePath(remoteDir),sourceName=fileName(name)
   if(!posix.isAbsolute(sourceDir)||!['file','directory'].includes(kind))throw new Error('Finder 下载来源无效')
   if(typeof destination!=='string'||!isAbsolute(destination)||destination.length>4096||destination.includes('\0'))throw new Error('Finder 目标路径无效')
   const path=resolve(destination);if(path===dirname(path))throw new Error('不能下载到文件系统根目录')
   const localName=localFileName(basename(path)),parent=await realpath(dirname(path));current()
   const target:PromisedTarget={parent,localName,name:sourceName,session,remoteDir:sourceDir,kind}
   await this.promisedTargetDirectory(target);current()
   const s=await this.sftp(session),attrs=await callback<Stats>(done=>s.lstat(posix.join(sourceDir,sourceName),done));current()
   if(attrs.isSymbolicLink()||(kind==='directory'?!attrs.isDirectory():!attrs.isFile()))throw new Error('远程项目类型已改变，仅支持普通文件或目录')
   root=randomUUID();this.promisedTargets.set(root,target)
   const request:TransferRequest={session,direction:'download',root,localDir:'',remoteDir:sourceDir,name:sourceName,localName}
   const id=await this.enqueue(request);return{id,request}
  }catch(error){if(root)this.releaseTransferRoot(root);const details=error as {code?:unknown;path?:unknown;syscall?:unknown}|null,systemError=Boolean(details&&(details.code!==undefined||details.path!==undefined||details.syscall!==undefined));throw new Error(!systemError&&error instanceof Error?error.message:message(error))}
 }
 async enqueueDropped(session:string,remoteDir:string,paths:string[]):Promise<DroppedUploadResult>{
  const jobs:DroppedUploadResult['jobs']=[],revision=this.rootRevision,sessionRevision=this.sessionRevisions.get(session)||0
  const current=()=>{if(revision!==this.rootRevision)throw new Error('文件窗口已关闭或能力已失效');if(sessionRevision!==(this.sessionRevisions.get(session)||0))throw new Error('连接已关闭，传输未提交')}
  try{
   if(typeof session!=='string'||!session||session.length>256||/[\x00-\x1f]/.test(session))throw new Error('连接引用无效')
   const destination=remotePath(remoteDir);if(!posix.isAbsolute(destination))throw new Error('拖入上传需要绝对远程目录路径')
   if(!Array.isArray(paths)||!paths.length||paths.length>200)throw new Error('每次拖入请选择 1–200 个文件或目录')
   const input=[...paths],sources:{parent:string;name:string}[]=[],seen=new Set<string>(),names=new Set<string>()
   for(const value of input){
    if(typeof value!=='string'||!isAbsolute(value)||value.length>4096||value.includes('\0'))throw new Error('拖入文件路径无效')
    const path=resolve(value);if(path===dirname(path))throw new Error('不能拖入文件系统根目录')
    localFileName(basename(path));const attrs=await lstat(path);current()
    if(attrs.isSymbolicLink()||!attrs.isFile()&&!attrs.isDirectory())throw new Error('拖入项目仅支持普通文件或目录，不跟随符号链接')
    const parent=await realpath(dirname(path)),canonical=await realpath(path),name=localFileName(basename(canonical))
    if(!sameLocalPath(canonical,join(parent,basename(path))))throw new Error('拖入文件路径已改变')
    const identity=localPathKey(canonical)
    current();if(seen.has(identity))continue;seen.add(identity)
    const key=process.platform==='win32'?name.toLowerCase():name
    if(names.has(key))throw new Error('拖入项目包含同名文件或目录，请分批上传')
    names.add(key);sources.push({parent,name})
   }
   for(const source of sources){
    current();const root=randomUUID(),request:TransferRequest={session,direction:'upload',root,localDir:'',remoteDir:destination,name:source.name}
    this.droppedSources.set(root,source)
    try{const id=await this.enqueue(request);jobs.push({id,name:source.name,request})}catch(error){this.releaseTransferRoot(root);throw error}
   }
   return{jobs}
  }catch(error){const details=error as {code?:unknown;path?:unknown;syscall?:unknown}|null,systemError=Boolean(details&&(details.code!==undefined||details.path!==undefined||details.syscall!==undefined));return{jobs,error:!systemError&&error instanceof Error&&/拖入|文件名称|文件名|路径|目录|连接|窗口|队列|能力/.test(error.message)?error.message:message(error)}}
 }
 async enqueue(request:TransferRequest){
  if(!request||typeof request!=='object')throw new Error('传输请求无效')
  const input={...request},revision=this.rootRevision
  if(typeof input.session!=='string'||!input.session||input.session.length>256||/[\x00-\x1f]/.test(input.session))throw new Error('连接引用无效')
  const revisions=new Map([[input.session,this.sessionRevisions.get(input.session)||0]])
  const name=fileName(input.name)
  let snapshot:TransferRequest,access:FileAccess[]
  if(input.direction==='remote-copy'){
   if(typeof input.targetSession!=='string'||!input.targetSession||input.targetSession.length>256||/[\x00-\x1f]/.test(input.targetSession))throw new Error('目标连接引用无效')
   revisions.set(input.targetSession,this.sessionRevisions.get(input.targetSession)||0)
   const sourceDir=remotePath(input.sourceDir),targetDir=remotePath(input.targetDir)
   if(!posix.isAbsolute(sourceDir)||!posix.isAbsolute(targetDir))throw new Error('远程复制需要绝对目录路径')
   snapshot={direction:'remote-copy',session:input.session,targetSession:input.targetSession,sourceDir,targetDir,name}
   access=[this.remoteAccess(snapshot.session,posix.join(sourceDir,name),false),this.remoteAccess(snapshot.targetSession,posix.join(targetDir,name),true)]
   await Promise.all(transferSessions(snapshot).map(id=>this.sftp(id)))
  }else if(input.direction==='upload'||input.direction==='download'){
   if(input.direction==='upload'&&input.localName!==undefined)throw new Error('上传不支持修改本机目标名称')
   const localName=input.localName===undefined?undefined:localFileName(input.localName)
   snapshot={direction:input.direction,session:input.session,root:input.root,localDir:localRelative(input.localDir),remoteDir:remotePath(input.remoteDir),name,...(localName===undefined?{}:{localName})}
   const dir=await this.localTransferDirectory(snapshot)
   access=[localAccess(join(dir,localName??name),input.direction==='download'),this.remoteAccess(input.session,posix.join(snapshot.remoteDir,name),input.direction==='upload')]
   await this.sftp(snapshot.session)
  }else throw new Error('传输方向无效')
  if(revision!==this.rootRevision)throw new Error('文件窗口已关闭或能力已失效')
  for(const [id,value]of revisions)if(value!==(this.sessionRevisions.get(id)||0))throw new Error('连接已关闭，传输未提交')
  let retiredRoot:string|undefined
  if(this.jobs.size>=200){for(const [id,j]of this.jobs){if(['completed','cancelled','failed'].includes(j.transfer.state)){this.jobs.delete(id);if(j.request.direction!=='remote-copy')retiredRoot=j.request.root;break}}if(this.jobs.size>=200)throw new Error('传输队列已满')}
  const id=randomUUID(),job:Job={release:reserveFileAccess(access),request:snapshot,controller:new AbortController(),transfer:{id,session:snapshot.session,...(snapshot.direction==='remote-copy'?{targetSession:snapshot.targetSession}:{}),direction:snapshot.direction,name:snapshot.name,total:0,done:0,state:'queued',message:'等待传输'}}
  this.jobs.set(id,job);if(retiredRoot)this.releaseTransferRoot(retiredRoot);this.publish(job);this.pump();return id
 }
 cancel(id:string){
  const copy=this.rdpCopies.get(id)
  if(copy){copy.controller.abort();copy.transfer.message='正在取消';this.emit({...copy.transfer});return}
  const job=this.jobs.get(id);if(!job)return;if(job.transfer.state==='queued'){job.release();job.transfer.state='cancelled';job.transfer.message='已取消';this.publish(job)}else if(job.transfer.state==='running'){job.controller.abort();job.transfer.message='正在取消';this.publish(job)}}
 cancelSession(session:string){this.sessionRevisions.set(session,(this.sessionRevisions.get(session)||0)+1);for(const job of this.jobs.values())if(transferSessions(job.request).includes(session))this.cancel(job.transfer.id);for(const [controller,id]of this.openOperations)if(id===session)controller.abort()}
 cancelAll(){for(const id of this.rdpCopies.keys())this.cancel(id);for(const id of this.jobs.keys())this.cancel(id);this.rootRevision++;this.roots.clear();this.droppedSources.clear();this.promisedTargets.clear();this.sessionRevisions.clear();this.defaultFolder=undefined;this.defaultFolderTask=undefined;void this.cleanupRemoteFiles().catch(()=>{})}
 private pump(){while(this.running<2){const job=[...this.jobs.values()].find(j=>j.transfer.state==='queued');if(!job)break;this.running++;job.transfer.state='running';job.transfer.message='正在传输';this.publish(job);void this.run(job).finally(()=>{this.running--;this.pump()})}}
 private async run(job:Job){const r=job.request,signal=job.controller.signal;let cleanup:(()=>Promise<void>)|undefined
 try{
 const updateProgress=createTransferProgress(job.transfer,()=>this.publish(job))
 if(r.direction==='remote-copy'){
  signal.throwIfAborted()
  const [sourceSftp,targetSftp]=await Promise.all([this.sftp(r.session),this.sftp(r.targetSession)])
  signal.throwIfAborted()
  await transferRemote({sourceSftp,targetSftp,sourcePath:posix.join(r.sourceDir,r.name),targetPath:posix.join(r.targetDir,r.name),sameServer:r.session===r.targetSession||sourceSftp===targetSftp||Boolean(this.sameServer?.(r.session,r.targetSession)),signal,confirm:this.confirm,progress:updateProgress})
  signal.throwIfAborted();job.transfer.state='completed';job.transfer.message='传输完成';return
 }
 const s=await this.sftp(r.session);const dir=await this.localTransferDirectory(r);const local=join(dir,localFileName(r.direction==='download'?(r.localName??r.name):r.name)),remote=posix.join(remotePath(r.remoteDir),fileName(r.name))
 const progress=new Transform({transform:(chunk:Buffer,_encoding,done)=>{try{updateProgress(job.transfer.done+chunk.length,job.transfer.total);done(null,chunk)}catch(error){done(error instanceof Error?error:new Error('传输进度更新失败'))}}})
 if(r.direction==='upload'){
  const source=await lstat(local);if(source.isDirectory()&&!source.isSymbolicLink()){await transferDirectory({direction:r.direction,localPath:local,remotePath:remote,sftp:s,signal,confirm:this.confirm,progress:updateProgress});job.transfer.state='completed';job.transfer.message='传输完成';return}if(!source.isFile()||source.isSymbolicLink())throw new Error('仅支持普通文件传输，不跟随符号链接');updateProgress(0,source.size)
  let target: Stats | undefined;try{target=await callback<Stats>(done=>s.lstat(remote,done));if(!target.isFile()||target.isSymbolicLink())throw new Error('同名目标不是普通文件')}catch(error){if((error as {code?:number}).code!==2)throw error}
  if(target&&!await this.confirm('覆盖远程文件？',remote))throw new Error('已取消覆盖')
  signal.throwIfAborted();const partial=posix.join(posix.dirname(remote),'.termdesk-'+job.transfer.id+'.part'),reader=createReadStream(local)
  let writer:ReturnType<SFTPWrapper['createWriteStream']>
  try{writer=s.createWriteStream(partial,{flags:'wx',mode:0o600})}catch(error){reader.destroy();throw error}
  writer.once('open',()=>{cleanup=()=>operation(done=>s.unlink(partial,done))})
  await pipeline(reader,progress,writer,{signal});signal.throwIfAborted();if(job.transfer.done!==job.transfer.total)throw new Error('源文件在传输期间发生变化')
  const current=await lstat(local);if(!current.isFile()||current.isSymbolicLink()||current.size!==source.size||current.mtimeMs!==source.mtimeMs||current.ino!==source.ino||current.dev!==source.dev)throw new Error('源文件在传输期间发生变化')
  if(target){
   const latest = await callback<Stats>(done=>s.lstat(remote,done))
   if (!latest.isFile() || latest.isSymbolicLink() || latest.size !== target.size || latest.mtime !== target.mtime) throw new Error('目标已变化，原文件未被覆盖')
  }
  signal.throwIfAborted()
  if(target)await operation(done=>s.ext_openssh_rename(partial,remote,done));else await operation(done=>s.rename(partial,remote,done))
 }else{
  const attrs=await callback<Stats>(done=>s.lstat(remote,done)),promised=this.promisedTargets.get(r.root);if(promised&&(attrs.isSymbolicLink()||(promised.kind==='directory'?!attrs.isDirectory():!attrs.isFile())))throw new Error('远程项目类型已改变，仅支持普通文件或目录');if(attrs.isDirectory()&&!attrs.isSymbolicLink()){await transferDirectory({direction:r.direction,localPath:local,remotePath:remote,sftp:s,signal,confirm:this.confirm,progress:updateProgress});job.transfer.state='completed';job.transfer.message='传输完成';return}if(!attrs.isFile()||attrs.isSymbolicLink())throw new Error('仅支持普通文件传输，不跟随符号链接');updateProgress(0,attrs.size)
  let target: Awaited<ReturnType<typeof lstat>> | undefined;try{target=await lstat(local);if(!target.isFile()||target.isSymbolicLink())throw new Error('同名目标不是普通文件');if(!await this.confirm('覆盖本地文件？',local))throw new Error('已取消覆盖')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  signal.throwIfAborted();const partial=join(dir,'.termdesk-'+job.transfer.id+'.part'),reader=s.createReadStream(remote)
  let writer:ReturnType<typeof createWriteStream>
  try{writer=createWriteStream(partial,{flags:'wx',mode:0o600})}catch(error){reader.destroy();throw error}
  writer.once('open',()=>{cleanup=()=>unlink(partial)})
  await pipeline(reader,progress,writer,{signal});signal.throwIfAborted();if(job.transfer.done!==job.transfer.total)throw new Error('源文件在传输期间发生变化')
  const current=await callback<Stats>(done=>s.lstat(remote,done));if(!current.isFile()||current.isSymbolicLink()||current.size!==attrs.size||current.mtime!==attrs.mtime)throw new Error('源文件在传输期间发生变化')
  await this.localTransferDirectory(r)
  if (target) {
   const latest = await lstat(local)
   if (!latest.isFile() || latest.isSymbolicLink() || latest.dev !== target.dev || latest.ino !== target.ino || latest.size !== target.size || latest.mtimeMs !== target.mtimeMs) throw new Error('目标已变化，原文件未被覆盖')
  }
  signal.throwIfAborted()
  if(target)await rename(partial,local);else{await link(partial,local);await unlink(partial)}
 }
 cleanup=undefined;job.transfer.state='completed';job.transfer.message='传输完成'
 }catch(error){const details=error as {code?:unknown;path?:unknown;syscall?:unknown}|null,systemError=Boolean(details&&(details.code!==undefined||details.path!==undefined||details.syscall!==undefined));job.transfer.state=signal.aborted||error instanceof DirectoryTransferError&&error.cancelled||error instanceof Error&&error.message==='已取消覆盖'?'cancelled':'failed';job.transfer.message=error instanceof DirectoryTransferError?error.message:job.transfer.state==='cancelled'?'已取消':!systemError&&error instanceof Error&&/普通文件|符号链接|同名|授权|路径|文件大小|源文件|目标已变化/.test(error.message)?error.message:message(error)
 }finally{if(cleanup)try{await cleanup()}catch{job.transfer.message+='；临时 .termdesk-'+job.transfer.id+'.part 文件可能残留'}job.release();this.publish(job)}}
}
