import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { maxWorkspaceKeys, type PivChoice } from '../shared/security'
import resources from './security-resources.json'
const maxSnapshotBytes=128*1024*1024
const maxDatabaseBytes=144*1024*1024
export const workspaceChanged='工作区数据库已变更或正在使用，已停止保存。请退出其他版本后重新打开 TermDesk。'
export function databaseVersion(file:string){
 const stat=lstatSync(file,{bigint:true})
 if(!stat.isFile()||stat.size<512||stat.size>maxDatabaseBytes||
    ['-wal','-journal','-shm'].some(s=>lstatSync(file+s,{throwIfNoEntry:false})))
   throw new Error('请选择完整且已关闭的 TermDesk 数据库')
 return [stat.dev,stat.ino,stat.size,stat.mtimeNs].join(':')
}
export interface HardwareKey { serial:number; public:string }
export type Pair=[HardwareKey,...HardwareKey[]]
export function validKey(key:HardwareKey){
 if(!key||!Number.isSafeInteger(key.serial)||key.serial<1||key.serial>0xffffffff)return false
 if(typeof key.public!=='string'||!/^B[A-Za-z0-9+/]{86}=$/.test(key.public))return false
 const point=Buffer.from(key.public,'base64')
 return point[0]===4 && point.toString('base64')===key.public
}
function distinctKeys(keys:HardwareKey[]){
 return Array.from(keys).every(validKey) && new Set(keys.map(k=>k.serial)).size===keys.length
   && new Set(keys.map(k=>k.public)).size===keys.length
}
// Older v5 envelopes can have up to 100 recipients. Keep every wrap when
// unlocking or rotating an existing workspace, but never grow an oversized set.
const maxStoredKeys=100
export function validStoredPair(keys:HardwareKey[]):keys is Pair {
 return Array.isArray(keys) && keys.length>=1 && keys.length<=maxStoredKeys && distinctKeys(keys)
}
export function validPair(keys:HardwareKey[],previousCount=0):keys is Pair {
 return validStoredPair(keys) && keys.length<=Math.max(maxWorkspaceKeys,previousCount)
}
export interface HardwareOptions { primaryVacant?:boolean; previousCount?:number }
export interface PivPrompt {
 touch:()=>void
 devices:(choices:PivChoice[],selected:number|undefined,select:(serial:number)=>void)=>void
}
export function eligibleDevices(devices:HardwareKey[],action:'pair'|'open',keys?:Pair) {
 if(!Array.isArray(devices)||!distinctKeys(devices))
  throw new Error('YubiKey 设备列表无效')
 if(action!=='pair'){
  if(!keys||!validStoredPair(keys))throw new Error('YubiKey 配对信息无效')
  // The stored order is primary first, regardless of the order reported by PC/SC.
  return keys.filter(key=>devices.some(device=>key.serial===device.serial && key.public===device.public))
 }
 return devices.filter(device=>!keys?.some(key=>key.serial===device.serial || key.public===device.public))
}
const nativeEnvironment:NodeJS.ProcessEnv=process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}
export class SecureNative {
 private verified=false
 constructor(readonly executable:string, private readonly beginPrompt?:()=>PivPrompt){}
 private verify(){
  if(this.verified)return
  const target=process.platform+'-'+process.arch
  const expected=resources[target as keyof typeof resources]
  if(!expected)throw new Error('当前平台没有工作区安全组件')
  for(const [file,hash] of Object.entries(expected)){
   const path=join(dirname(this.executable),file)
   if(!lstatSync(path).isFile()||createHash('sha256').update(readFileSync(path)).digest('hex')!==hash)throw new Error('工作区安全组件校验失败，请重新安装 TermDesk')
  }
  this.verified=true
 }
 private database(mode:'read'|'create',file:string,input?:string){
  this.verify()
  const result=spawnSync(this.executable,[mode,file],{input,encoding:'utf8',env:nativeEnvironment,windowsHide:true,maxBuffer:maxSnapshotBytes,timeout:30000})
  if(result.error||result.status!==0)throw new Error('无法读取或写入 TermDesk SQLCipher 数据库')
  return result.stdout
 }
 read(file:string){
  databaseVersion(file)
  return this.database('read',file)
 }
 write(file:string,content:string,exclusive=false,expected?:string){
  if(Buffer.byteLength(content)>maxSnapshotBytes)throw new Error('工作区快照超过 128 MiB，未保存')
  const tmp=join(dirname(file),'.termdesk-'+randomUUID()+'.tmp')
  closeSync(openSync(tmp,'wx',0o600))
  try{
   this.database('create',tmp,content)
   if(lstatSync(tmp).size>maxDatabaseBytes)throw new Error('工作区数据库超过 144 MiB，未保存')
   if(this.read(tmp)!==content)throw new Error('数据库写入校验失败')
   const version=databaseVersion(tmp)
   if(exclusive){
    try{linkSync(tmp,file)}catch(error){
     const code=(error as NodeJS.ErrnoException).code
     if(code==='EEXIST')throw new Error('备份文件已存在，请使用新文件名')
     if(!['EPERM','ENOSYS','ENOTSUP','EOPNOTSUPP'].includes(code??''))throw error
     copyFileSync(tmp,file,constants.COPYFILE_EXCL)
     return databaseVersion(file)
    }
   }else{
    // Wails and Electron have independent process locks. Check immediately
    // before replacing the database, after the temporary file is verified.
    if(expected!==undefined){
     let current:string
     try{current=databaseVersion(file)}catch{throw new Error(workspaceChanged)}
     if(current!==expected)throw new Error(workspaceChanged)
    }
    renameSync(tmp,file)
   }
   return version
  }finally{if(existsSync(tmp))unlinkSync(tmp)}
 }
 async hardware(action:'pair'|'seal'|'open',signal:AbortSignal,keys?:Pair,data?:Buffer,aad?:Buffer,{previousCount,primaryVacant}:HardwareOptions={}):Promise<unknown>{
  signal.throwIfAborted()
  const prompt=action==='seal'?undefined:this.beginPrompt?.()
  this.verify()
  const deadline=Date.now()+45000
  const remaining=()=>Math.max(1,deadline-Date.now())
  const request={action,keys,previousCount,data:data?.toString('base64'),aad:aad?.toString('base64')}
  if(action==='seal')return this.runHardware(request,signal,remaining())
  let candidates:HardwareKey[]=[]
  let waiting=false
  while(!candidates.length){
   signal.throwIfAborted()
   const devices=await this.runHardware({action:'list'},signal,remaining()) as HardwareKey[]
   candidates=eligibleDevices(devices,action,keys)
   if(candidates.length)break
   if(!waiting && devices.length){
    prompt?.devices([],undefined,()=>{})
    waiting=true
   }
   if(Date.now()>=deadline)throw new Error(action!=='pair'?'未检测到匹配的已配对钥匙':'未检测到可登记的新钥匙')
   await delay(Math.min(650,remaining()),undefined,{signal})
  }
  const choices:PivChoice[]=candidates.map(({serial})=>{
   if(action==='pair')return {serial}
   const index=keys!.findIndex(key=>key.serial===serial)+Number(!!primaryVacant)
   return index===0?{serial,role:'primary'}:{serial,role:'backup',backupNumber:index}
  })
  // Never guess which unregistered key the user wants to enroll. For a known
  // pair start with the primary immediately, allowing a switch while waiting.
  let selected=action!=='pair'||candidates.length===1?candidates[0]:undefined
  if(!selected&&!prompt)throw new Error('请选择要登记的 YubiKey')
  for(;;){
   signal.throwIfAborted()
   if(Date.now()>=deadline)throw new Error('选择或触摸 YubiKey 超时，请重试')
   const target=selected
   const attempt=new AbortController()
   const active=AbortSignal.any([signal,attempt.signal])
   prompt?.devices(choices,target?.serial,serial=>{
    const next=candidates.find(key=>key.serial===serial)
    if(active.aborted||!next||next===target)return
    selected=next
    attempt.abort()
   })
   try{
    if(!target){
     await delay(remaining(),undefined,{signal:active})
     throw new Error('选择 YubiKey 超时，请重试')
    }
    const operation=action==='pair' && keys?.length?'pair-new':action
    const result=await this.runHardware({...request,action:operation,target},active,remaining(),line=>{
     if(line==='pair-touch-ready')prompt?.touch()
    })
    active.throwIfAborted()
    if(action==='pair'){
     const paired=result as HardwareKey
     if(!validKey(paired)||paired.serial!==target.serial||paired.public!==target.public)throw new Error('登记设备已更改，请重新选择')
    }
    return result
   }catch(error){
    // runHardware settles on child close, so the old request is gone before
    // another device can be asked to touch.
    if(!attempt.signal.aborted||signal.aborted)throw error
   }
  }
 }
 async manageCard(card:import('../shared/pivCard').CardRequest & {confirm:boolean},signal:AbortSignal,onTouch:(waiting:boolean)=>void){
  signal.throwIfAborted()
  this.verify()
  let timer:ReturnType<typeof setTimeout>|undefined
  let waiting=false
  const show=()=>{
   if(signal.aborted||waiting)return
   waiting=true
   onTouch(true)
  }
  const hide=()=>{
   clearTimeout(timer)
   if(waiting)onTouch(false)
   waiting=false
  }
  try{
   return await this.runHardware({action:'piv-card',card},signal,60000,line=>{
    if(line==='piv-touch-always')show()
    // A cached touch can complete the signature without another tap.
    if(line==='piv-touch-cached')timer=setTimeout(show,250)
    if(line==='piv-touch-done')hide()
   }) as import('../shared/pivCard').CardStatus
  }finally{hide()}
 }
 private runHardware(request:object,signal:AbortSignal,timeout:number,onProgress?:(line:string)=>void):Promise<unknown>{
  return new Promise((resolve,reject)=>{
   const child=spawn(this.executable,[],{cwd:dirname(this.executable),env:nativeEnvironment,windowsHide:true,stdio:['pipe','pipe','pipe']})
   const progress=createInterface({input:child.stderr})
   progress.on('line',line=>{if(!signal.aborted)onProgress?.(line)})
   const chunks:Buffer[]=[]
   const cancel=()=>{child.kill('SIGKILL')}
   const timer=setTimeout(cancel,timeout)
   signal.addEventListener('abort',cancel,{once:true})
   let size=0
   child.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>32768)cancel();else chunks.push(b)})
   child.once('error',()=>reject(new Error('无法启动 YubiKey 组件')))
   child.stdin.on('error',()=>{})
   child.once('close',code=>{
    clearTimeout(timer);progress.close();signal.removeEventListener('abort',cancel)
    const output=Buffer.concat(chunks)
    try{
     if(signal.aborted)throw new Error('已取消 YubiKey 操作')
     if(code!==0)throw new Error('YubiKey 未完成操作，请重新插入并触摸')
     const reply=JSON.parse(output.toString())
     if(reply.error)throw new Error(String(reply.error))
     resolve(reply.result)
    }catch(error){reject(error)}finally{output.fill(0);for(const chunk of chunks)chunk.fill(0)}
   })
   const input=Buffer.from(JSON.stringify(request)+'\n')
   // The native helper monitors stdin for cancellation while waiting for touch.
   child.stdin.write(input,()=>input.fill(0))
  })
 }
}
