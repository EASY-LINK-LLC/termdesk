import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import resources from './security-resources.json'
export interface HardwareKey { serial:number; public:string }
export type Pair=[HardwareKey,HardwareKey]
export function validKey(key:HardwareKey){return key && Number.isSafeInteger(key.serial)&&key.serial>0&&key.serial<=0xffffffff&&typeof key.public==='string'&&/^B[A-Za-z0-9+/]{86}=$/.test(key.public)&&Buffer.from(key.public,'base64')[0]===4}
export function validPair(keys:Pair){return Array.isArray(keys)&&keys.length===2&&keys.every(validKey)&&keys[0].serial!==keys[1].serial&&keys[0].public!==keys[1].public}
const nativeEnvironment:NodeJS.ProcessEnv=process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{}
export class SecureNative {
 private verified=false
 constructor(readonly executable:string, private readonly beginPrompt?:()=>()=>void){}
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
  const result=spawnSync(this.executable,[mode,file],{input,encoding:'utf8',env:nativeEnvironment,windowsHide:true,maxBuffer:128*1024*1024,timeout:30000})
  if(result.error||result.status!==0)throw new Error('无法读取或写入 TermDesk SQLCipher 数据库')
  return result.stdout
 }
 read(file:string){
  const st=lstatSync(file)
  if(!st.isFile()||st.size<512||st.size>144*1024*1024||['-wal','-journal','-shm'].some(s=>existsSync(file+s)))throw new Error('请选择完整且已关闭的 TermDesk 数据库')
  return this.database('read',file)
 }
 write(file:string,content:string,exclusive=false){
  const tmp=join(dirname(file),'.termdesk-'+randomUUID()+'.tmp')
  closeSync(openSync(tmp,'wx',0o600))
  try{
   this.database('create',tmp,content)
   if(this.database('read',tmp)!==content)throw new Error('数据库写入校验失败')
   if(exclusive){
    try{linkSync(tmp,file)}catch(error){
     const code=(error as NodeJS.ErrnoException).code
     if(code==='EEXIST')throw new Error('备份文件已存在，请使用新文件名')
     if(!['EPERM','ENOSYS','ENOTSUP','EOPNOTSUPP'].includes(code??''))throw error
     copyFileSync(tmp,file,constants.COPYFILE_EXCL)
    }
   }else renameSync(tmp,file)
  }finally{if(existsSync(tmp))unlinkSync(tmp)}
 }
 async hardware(action:'pair'|'seal'|'open',signal:AbortSignal,keys?:Pair,data?:Buffer,aad?:Buffer):Promise<unknown>{
  signal.throwIfAborted()
  const touchReady=action==='seal'?undefined:this.beginPrompt?.()
  this.verify()
  const deadline=Date.now()+45000
  const request={action,keys,data:data?.toString('base64'),aad:aad?.toString('base64')}
  for(;;){
   signal.throwIfAborted()
   try{return await this.runHardware(request,signal,Math.max(1,deadline-Date.now()),touchReady)}
   catch(error){
    if(action==='seal'||!(error instanceof Error)||error.message!=='未检测到智能卡读卡器，请插入 YubiKey'||Date.now()>=deadline)throw error
    await delay(650,undefined,{signal})
   }
  }
 }
 private runHardware(request:object,signal:AbortSignal,timeout:number,touchReady?:()=>void):Promise<unknown>{
  return new Promise((resolve,reject)=>{
   const child=spawn(this.executable,[],{cwd:dirname(this.executable),env:nativeEnvironment,windowsHide:true,stdio:['pipe','pipe','pipe']})
   const progress=createInterface({input:child.stderr})
   progress.on('line',line=>{if(line==='pair-touch-ready'&&!signal.aborted)touchReady?.()})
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
