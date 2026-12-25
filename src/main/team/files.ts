import {randomUUID} from 'node:crypto'
import {constants as flags} from 'node:fs'
import {link,lstat,open,unlink,type FileHandle} from 'node:fs/promises'
import {basename,dirname,join} from 'node:path'
import type {BrowserWindow} from 'electron'
import type {FileEntryWithStats,SFTPWrapper,Stats} from 'ssh2'
import type {TeamAction,TeamEntry,TeamFileRequest,TeamFileResult,TeamGrant} from '../../shared/team'

export function component(name:unknown):name is string{
  return typeof name==='string'&&name!=='.'&&name!=='..'&&!!name&&Buffer.byteLength(name)<=255&&
    !/[\/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFFFD]/u.test(name)&&Buffer.from(name).toString()===name
}
export function remote(path:unknown,root=false):path is string{
  if(typeof path!=='string'||!path.startsWith('/')||Buffer.byteLength(path)>4096)return false
  return path==='/'?root:path.slice(1).split('/').every(component)
}

function localName(name:string){
  return component(name)&&!/[<>:"|?*]|[. ]$/.test(name)&&!/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
}
export interface TeamDialogs {
  choose(remote:string):Promise<string|undefined>
  destination(name:string):Promise<string|undefined>
  confirm(path:string,destination?:string):Promise<boolean>
}
export function fileDialogs(parent:BrowserWindow,grant:TeamGrant,signal:AbortSignal):TeamDialogs{
  const title=grant.username+'@'+grant.name
  return {
    async choose(path){
      const {dialog}=await import('electron')
      signal.throwIfAborted()
      const selected=await dialog.showOpenDialog(parent,{title:'上传到 '+title+' · '+path,message:'上传到 '+title+' · '+path,buttonLabel:'上传',properties:['openFile','dontAddToRecent']})
      signal.throwIfAborted()
      if(!selected.canceled&&selected.filePaths.length===1)return selected.filePaths[0]
    },
    async destination(name){
      const {dialog}=await import('electron')
      signal.throwIfAborted()
      const target=await dialog.showSaveDialog(parent,{title:'从 '+title+' 下载至新文件',defaultPath:localName(name)?name:'team-download.bin',buttonLabel:'保存新文件',properties:['dontAddToRecent']})
      signal.throwIfAborted()
      if(!target.canceled)return target.filePath
    },
    async confirm(path,destination){
      const {dialog}=await import('electron')
      signal.throwIfAborted()
      const answer=await dialog.showMessageBox(parent,{type:'warning',message:destination?'确认更改远端文件名？':'确认删除远端文件？',
        detail:[title,path,destination?'改为 '+destination:'此操作无法撤销。'].join('\n'),buttons:['取消',destination?'改名':'删除'],cancelId:0,defaultId:0,signal})
      signal.throwIfAborted()
      return answer.response===1
    }
  }
}

// The renderer never supplies a local path. A temporary file and an exclusive
// link prevent races with files created after the native save dialog.
export async function saveNewFile(destination:string,signal:AbortSignal,write:(target:FileHandle)=>Promise<void>){
  signal.throwIfAborted()
  if(!localName(basename(destination)))throw Error('本机文件名无效')
  const tmp=join(dirname(destination),'.termdesk-team-'+randomUUID()+'.part')
  let owned=false
  try{
    const file=await open(tmp,'wx',0o600)
    owned=true
    try{
      signal.throwIfAborted()
      await write(file)
      await file.sync()
    }finally{await file.close()}
    signal.throwIfAborted()
    await link(tmp,destination)
  }finally{
    if(owned)await unlink(tmp)
  }
}

const chunkSize=32*1024
function validSize(n:number){return Number.isSafeInteger(n)&&n>=0}
function describe(entry:FileEntryWithStats):TeamEntry{
  const {filename:name,attrs}=entry
  if(!component(name)||!attrs||!validSize(attrs.size)||!validSize(attrs.mtime))throw Error('无效目录项')
  const type=attrs.isDirectory()?'directory':attrs.isFile()?'file':'other'
  return {name,type,size:attrs.size,mtime:attrs.mtime}
}
class FileFailure extends Error {}
const invalidFile=()=>new FileFailure('文件操作未确认，请检查路径、授权范围和会话记录')

export class TeamFiles{
  private busy=false
  private lastUpdate=0
  constructor(private sftp:SFTPWrapper,private allowed:TeamAction,private signal:AbortSignal,
    private progress:(bytes:number,total:number)=>void,private stop:()=>void){}
  private update(bytes:number,total:number){
    if(bytes!==0&&bytes!==total&&Date.now()-this.lastUpdate<150)return
    this.lastUpdate=Date.now()
    if(!this.signal.aborted)this.progress(bytes,total)
  }
  private call<T=void>(fn:(cb:(err:Error|null|undefined,value:T)=>void)=>void):Promise<T>{
    this.signal.throwIfAborted()
    return new Promise<T>((resolve,reject)=>{
      const finish=()=>{clearTimeout(timer);this.signal.removeEventListener('abort',abort)}
      const abort=()=>{finish();reject(invalidFile())}
      const timer=setTimeout(()=>{abort();this.stop()},30000)
      this.signal.addEventListener('abort',abort,{once:true})
      try{
        fn((err,value)=>{
          finish()
          if(this.signal.aborted)reject(invalidFile())
          else if(err)reject(err)
          else resolve(value)
        })
      }catch(error){finish();reject(error)}
    })
  }
  private async list(path:string){
    const dir=await this.call<Buffer>(cb=>this.sftp.opendir(path,cb))
    const items:TeamEntry[]=[],names=new Set<string>()
    try{
      while(true){
        let entries:FileEntryWithStats[]
        try{entries=await this.call(cb=>this.sftp.readdir(dir,cb))}
        catch(error){if((error as {code?:number})?.code===1)break;throw error}
        if(!Array.isArray(entries)||!entries.length)break
        for(const entry of entries){
          if(['.','..'].includes(entry.filename))continue
          if(items.length>=20000||names.has(entry.filename))throw new FileFailure('目录过大或有重名项，已停止读取')
          names.add(entry.filename)
          items.push(describe(entry))
        }
      }
    }finally{if(!this.signal.aborted)await this.call(cb=>this.sftp.close(dir,cb))}
    return {items}
  }
  private async upload(path:string,source:string){
    const initial=await lstat(source)
    if(!initial.isFile()||!validSize(initial.size))throw new FileFailure('只能上传普通文件')
    const input=await open(source,flags.O_RDONLY|(flags.O_NOFOLLOW||0))
    try{
      const before=await input.stat()
      if(!before.isFile()||before.dev!==initial.dev||before.ino!==initial.ino||!validSize(before.size))throw invalidFile()
      const size=before.size
      this.update(0,size)
      // The gateway commits a new file only after all announced bytes and a
      // successful CLOSE. Disconnect on interruption instead of closing it.
      const handle=await this.call<Buffer>(cb=>this.sftp.open(path,'wx',{size,mode:0o600},cb))
      try{
        const buffer=Buffer.alloc(chunkSize)
        for(let offset=0;offset<size;){
          const {bytesRead}=await input.read(buffer,0,Math.min(size-offset,buffer.length),offset)
          if(!bytesRead)throw invalidFile()
          await this.call(cb=>this.sftp.write(handle,buffer,0,bytesRead,offset,cb))
          offset+=bytesRead
          this.update(offset,size)
        }
        const after=await input.stat()
        if(after.size!==size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)throw new FileFailure('上传期间源文件已改变，已停止提交')
        await this.call(cb=>this.sftp.close(handle,cb))
      }catch(error){this.stop();throw error}
      return {bytes:size}
    }finally{await input.close()}
  }
  private async download(path:string,destination:string){
    let size=0
    await saveNewFile(destination,this.signal,async output=>{
      const handle=await this.call<Buffer>(cb=>this.sftp.open(path,'r',cb))
      try{
        const before=await this.call<Stats>(cb=>this.sftp.fstat(handle,cb))
        if(!before.isFile()||!validSize(before.size))throw invalidFile()
        size=before.size
        this.update(0,size)
        const buffer=Buffer.alloc(chunkSize)
        for(let offset=0;offset<size;){
          const length=Math.min(size-offset,buffer.length)
          const n=await this.call<number>(cb=>this.sftp.read(handle,buffer,0,length,offset,cb))
          if(!Number.isInteger(n)||n<1||n>length)throw invalidFile()
          await output.writeFile(buffer.subarray(0,n))
          offset+=n
          this.update(offset,size)
        }
        const after=await this.call<Stats>(cb=>this.sftp.fstat(handle,cb))
        if(!after.isFile()||after.size!==size||after.mtime!==before.mtime)throw new FileFailure('下载期间源文件已改变，未保存副本')
      }finally{if(!this.signal.aborted)await this.call(cb=>this.sftp.close(handle,cb))}
    })
    return {bytes:size}
  }
  async perform(req:TeamFileRequest,dialogs:TeamDialogs):Promise<TeamFileResult>{
    this.signal.throwIfAborted()
    if(this.busy)throw Error('当前文件操作尚未结束')
    if(!req||req.action!==this.allowed||!remote(req.path,req.action==='sftp.list')||
      (req.action==='sftp.rename'?(!remote(req.destination)||req.destination===req.path):req.destination!==undefined))
      throw Error('文件操作超出授权范围或远端路径无效')
    const {action,path,destination}=req
    this.busy=true
    try{
      switch(action){
        case 'sftp.list':return await this.list(path)
        case 'sftp.upload':{
          const source=await dialogs.choose(path)
          return source?await this.upload(path,source):{cancelled:true}
        }
        case 'sftp.download':{
          const target=await dialogs.destination(path.split('/').at(-1)!)
          return target?await this.download(path,target):{cancelled:true}
        }
        case 'sftp.rename':
        case 'sftp.delete':
          if(!await dialogs.confirm(path,destination))return {cancelled:true}
          if(action==='sftp.rename')await this.call(cb=>this.sftp.rename(path,destination!,cb))
          else await this.call(cb=>this.sftp.unlink(path,cb))
          return {}
        default:throw invalidFile()
      }
    }catch(error){
      if(error instanceof FileFailure)throw error
      if((error as {code?:string})?.code==='EEXIST')throw Error('目标已存在，请另选未使用的文件名')
      if(this.signal.aborted)throw Error('传输中断，请核对会话记录后重新连接')
      throw invalidFile()
    }finally{this.busy=false}
  }
}
