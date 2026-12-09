import { vmrackDocument, readVmrackRecord } from './vmrack'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { SecurityManager, derive, minutes, password, seal, unseal, validateLegacy, type Sealed } from './security'
import { SecureNative, validKey, validPair, type Pair, type HardwareKey } from './secureNative'
import { parseRootPasswords, rootPasswordDocument, sameServer } from './hostRootPasswords'
import { parseWorkspace } from '../shared/model'
import { WorkspacePasswordError, type SecurityState, type LockMinutes } from '../shared/security'

import { fidoDocument, parseFidoCredentials } from './fidoCredentials'

import { rdpKeysDocument, parseRdpKeyProfiles } from '../shared/rdpKeys'

const legacyFiles=['workspace-v1.json','credentials-v1.json','snippets-v1.json','known-hosts-v1.json','known-rdp-certificates-v1.json','host-systems-v1.json'] as const
const files = [...legacyFiles, fidoDocument, rootPasswordDocument, vmrackDocument, rdpKeysDocument] as const
type FileName=typeof files[number]
type PasswordAuth={mode:'password';salt:string;key:Sealed}
type HardwareAuth={mode:'yubikey';keys:Pair;key:string}
type Auth=PasswordAuth|HardwareAuth
type Documents=Partial<Record<FileName,Sealed>>
interface Snapshot {version:1;id:string;auth:Auth;lockMinutes:LockMinutes;documents:Documents;mac:string}
export interface DocumentStore {read(name:FileName):string|undefined;write(name:FileName,content:string):void}
const aad=(id:string,label:string)=>'termdesk/workspace/v1/'+id+'/'+label
function sign(s:Snapshot,key:Buffer){
 return createHmac('sha256',key).update(JSON.stringify([s.version,s.id,s.auth,s.lockMinutes,s.documents])).digest()
}
function verifyIntegrity(s:Snapshot,key:Buffer){
 if(key.length!==32||!timingSafeEqual(sign(s,key),Buffer.from(s.mac,'base64')))throw new Error('数据库完整性校验失败')
}
function validate(s:Snapshot){
 if(s?.version!==1||typeof s.id!=='string'||!/^[a-f0-9-]{36}$/.test(s.id)||!s.documents||typeof s.documents!=='object'||Array.isArray(s.documents)||Object.keys(s.documents).some(n=>!files.includes(n as FileName)))throw new Error('数据库格式不兼容')
 minutes(s.lockMinutes)
 if(s.auth?.mode==='password'){if(!/^[A-Za-z0-9+/]{22}==$/.test(s.auth.salt))throw new Error('主密码配置无效')}
 else if(s.auth?.mode!=='yubikey'||!validPair(s.auth.keys)||typeof s.auth.key!=='string'||s.auth.key.length>16384)throw new Error('数据库解锁配置无效')
 if(typeof s.mac!=='string'||Buffer.from(s.mac,'base64').length!==32)throw new Error('数据库校验信息无效')
 return s
}
function checkContent(name:FileName,text:string){
 if(Buffer.byteLength(text)>16_000_000)throw new Error('工作区记录超过容量限制')
 if(name==='credentials-v1.json'||name==='snippets-v1.json')validateLegacy(text,name)
 else if(name===rdpKeysDocument)parseRdpKeyProfiles(text)
 else if(name===vmrackDocument)readVmrackRecord(text)
 else if(name===rootPasswordDocument)parseRootPasswords(text)
 else if(name===fidoDocument)parseFidoCredentials(text)
 else if(name==='workspace-v1.json')parseWorkspace(JSON.parse(text))
 else {
  const value=JSON.parse(text)
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('无效的工作区记录')
  if(name==='known-hosts-v1.json'&&!Object.values(value).every(v=>typeof v==='string'))throw new Error('SSH 信任记录无效')
  if(name==='host-systems-v1.json'&&(value.version!==1||!value.systems||typeof value.systems!=='object'||Array.isArray(value.systems)))throw new Error('主机系统记录无效')
  if(name==='known-rdp-certificates-v1.json'&&(value.version!==1||!Array.isArray(value.entries)))throw new Error('RDP 信任记录无效')
 }
}
export class WorkspaceDatabase implements DocumentStore {
 readonly file:string
 private snapshot?:Snapshot
 private sessionSecrets = new Map<string,Sealed>()
 private dataKey?:Buffer
 private failure?:string
 private revision=0
 private activityTime=0
 private queue:Promise<unknown>=Promise.resolve()
 private controller=new AbortController()
 private importing=false
 private failures=0
 constructor(private directory:string,private native:SecureNative,private legacy:SecurityManager,private changed:(value:SecurityState)=>void){
  this.file=join(directory,'termdesk.db')
 }
 async initialize(){
  mkdirSync(this.directory,{recursive:true,mode:0o700})
  try{if(existsSync(this.file))this.snapshot=validate(JSON.parse(this.native.read(this.file)))
   else await this.legacy.initialize()
  }catch{this.failure='无法读取 TermDesk 数据库，请恢复完整备份后重试。'}
 }
 status():SecurityState{
  if(this.failure)return {configured:true,locked:true,lockMinutes:5,error:this.failure}
  if(!this.snapshot)return this.legacy.status()
  return {configured:true,locked:!this.dataKey,lockMinutes:this.snapshot.lockMinutes,mode:this.snapshot.auth.mode}
 }
 private serialize<T>(operation:(revision:number)=>Promise<T>){
  const revision=this.revision
  const pending=this.queue.then(()=>{this.current(revision);return operation(revision)})
  this.queue=pending.catch(()=>{});return pending
 }
 whenIdle(){return this.queue}
 private current(revision:number){if(revision!==this.revision)throw new Error('工作区已锁定或操作已取消');if(this.failure)throw new Error(this.failure)}
 private publish(){this.changed(this.status());return this.status()}
 assertUnlocked(){this.checkIdle();if(!this.dataKey||!this.snapshot)throw new Error('请先解锁工作区')}
 checkIdle(){if(this.dataKey&&this.snapshot&&Date.now()-this.activityTime>=this.snapshot.lockMinutes*60000)this.lock()}
 activity(){this.checkIdle();if(this.dataKey)this.activityTime=Date.now()}
 cancel(){this.controller.abort();this.controller=new AbortController();this.revision++}
 lock(){this.cancel();this.dataKey?.fill(0);this.dataKey=undefined;this.legacy.lock();return this.publish()}
 private enter(key:Buffer){this.dataKey?.fill(0);this.dataKey=Buffer.from(key);this.activityTime=Date.now();this.failures=0;return this.publish()}
 private save(s:Snapshot,key:Buffer){
  const next={...s,mac:sign(s,key).toString('base64')}
  this.native.write(this.file,JSON.stringify(next));this.snapshot=next
 }
 read(name:FileName){
  this.assertUnlocked()
  const value=this.snapshot!.documents[name];if(!value)return
  const plain=unseal(value,this.dataKey!,aad(this.snapshot!.id,name))
  try{return plain.toString('utf8')}finally{plain.fill(0)}
 }
 write(name:FileName,text:string){
  this.writeDocuments([[name,text]])
 }
 writeDocuments(changes:ReadonlyArray<readonly [FileName,string]>){
  if(this.importing)throw new Error('正在导入数据库，请稍后再保存')
  this.assertUnlocked()
  const snapshot=this.snapshot!,documents={...snapshot.documents}
  const updates = new Map(changes)
  const workspace = updates.get('workspace-v1.json')
  if (workspace && documents[rootPasswordDocument] && !updates.has(rootPasswordDocument)) {
   const hosts = new Map(parseWorkspace(JSON.parse(workspace)).hosts.map(host => [host.id, host]))
   const previous = parseRootPasswords(this.read(rootPasswordDocument))
   const retained = previous.filter(record => {
    const host = hosts.get(record.hostId)
    return host && sameServer(record, host)
   })
   if (previous.length !== retained.length) updates.set(rootPasswordDocument, JSON.stringify(retained))
  }
  for(const [name,text] of updates){
   checkContent(name,text)
   const plain=Buffer.from(text)
   try{documents[name]=seal(plain,this.dataKey!,aad(snapshot.id,name))}finally{plain.fill(0)}
  }
  this.save({...snapshot,documents},this.dataKey!)
 }
 rootDraft(session:string) {
  const label = 'root-draft/'+session
  return {
   save:(value:string)=>{
    this.assertUnlocked()
    const plain=Buffer.from(value)
    try { this.sessionSecrets.set(label,seal(plain,this.dataKey!,aad(this.snapshot!.id,label))) }
    finally { plain.fill(0) }
   },
   read:()=>{
    this.assertUnlocked()
    const blob=this.sessionSecrets.get(label)
    if (!blob) throw new Error('本次密码草稿已释放')
    const plain=unseal(blob,this.dataKey!,aad(this.snapshot!.id,label))
    try { return plain.toString('utf8') } finally { plain.fill(0) }
   },
   clear:()=>{this.sessionSecrets.delete(label)}
  }
 }
 // Temporary login material follows key rotation but is never written to disk.
 storeElevationKey(session:string,pem:Buffer) {
  this.assertUnlocked()
  const label='sudo-key/'+session
  this.sessionSecrets.set(label,seal(pem,this.dataKey!,aad(this.snapshot!.id,label)))
 }
 clearElevationKey(session:string) { this.sessionSecrets.delete('sudo-key/'+session) }
 withElevationKey<T>(session:string,password:string,sign:(pem:Buffer)=>T,signal:AbortSignal) {
  return this.serialize(async revision=>{
   this.assertUnlocked()
   signal.throwIfAborted()
   const snapshot=this.snapshot!, label='sudo-key/'+session
   const key=await this.authorize(snapshot,password,revision,AbortSignal.any([signal,this.controller.signal]))
   try {
    this.assertUnlocked()
    signal.throwIfAborted()
    const blob=this.sessionSecrets.get(label)
    if (!blob) throw new Error('登录密钥已释放，请重新连接')
    const pem=unseal(blob,key,aad(snapshot.id,label))
    try { return sign(pem) } finally { pem.fill(0) }
   } finally { key.fill(0) }
  })
 }
 private async passwordAuth(value:string,key:Buffer,id:string):Promise<PasswordAuth>{
  password(value)
  const salt=randomBytes(16),wrapping=await derive(value,salt)
  try{return {mode:'password',salt:salt.toString('base64'),key:seal(key,wrapping,aad(id,'password'))}}finally{wrapping.fill(0)}
 }
 async pair():Promise<HardwareKey>{
  const signal=this.controller.signal
  const key=await this.native.hardware('pair',signal) as HardwareKey
  if(signal.aborted||!validKey(key))throw new Error('PIV 84 配对失败')
  return key
 }
 private async hardwareAuth(keys:Pair,key:Buffer,id:string):Promise<HardwareAuth>{
  if(!validPair(keys))throw new Error('主、备钥匙必须是两把不同的 YubiKey')
  const wrapped=await this.native.hardware('seal',this.controller.signal,keys,key,Buffer.from(aad(id,'hardware')))
  if(typeof wrapped!=='string'||!Buffer.from(wrapped,'base64').subarray(0,3).equals(Buffer.from('v3:')))throw new Error('硬件密钥封装失败')
  return {mode:'yubikey',keys,key:wrapped}
 }
 private async authorize(s:Snapshot,value:string,revision:number,signal=this.controller.signal){
  let key:Buffer
  if(s.auth.mode==='password'){
   password(value)
   if(this.failures)await new Promise(r=>setTimeout(r,Math.min(1000,this.failures*150)))
   const wrap=await derive(value,Buffer.from(s.auth.salt,'base64'))
   try{key=unseal(s.auth.key,wrap,aad(s.id,'password'))}catch{this.failures++;throw new WorkspacePasswordError('主密码错误或数据库已损坏')}finally{wrap.fill(0)}
  }else{
   const result=await this.native.hardware('open',signal,s.auth.keys,Buffer.from(s.auth.key,'base64'),Buffer.from(aad(s.id,'hardware')))
   if(typeof result!=='string')throw new Error('YubiKey 解锁失败')
   key=Buffer.from(result,'base64')
  }
  try{this.current(revision);verifyIntegrity(s,key);return key}
  catch(e){key.fill(0);throw e}
 }
 readForRootExport<T>(select: (read: (name: typeof rootPasswordDocument | 'credentials-v1.json') => string | undefined) => T) {
  return this.readForExport('',true,select)
 }
 readCredentialForExport<T>(password:string, select:(content:string|undefined)=>T) {
  return this.readForExport(password,false,read=>select(read('credentials-v1.json')))
 }
 // Decrypt with the freshly unwrapped key, including when the database is open.
 private readForExport<T>(password:string, hardwareOnly:boolean, select:(read:(name:typeof rootPasswordDocument | 'credentials-v1.json')=>string|undefined)=>T) {
  return this.serialize(async revision => {
   this.assertUnlocked()
   const snapshot = this.snapshot!
   if (hardwareOnly && snapshot.auth.mode !== 'yubikey') throw new Error('请先在安全设置中配对 YubiKey 并启用硬件解锁，再导出 root 密码')
   const key = await this.authorize(snapshot, password, revision)
   try {
    this.assertUnlocked()
    return select(name => {
     const blob = this.snapshot!.documents[name]
     if (!blob) return undefined
     const plain = unseal(blob, key, aad(snapshot.id, name))
     try { return plain.toString('utf8') } finally { plain.fill(0) }
    })
   } finally { key.fill(0) }
  })
 }
 private create(value:string,timeout:unknown,keys:Pair|undefined,legacyAccess?:'unlock'|'migrate'){
  return this.serialize(async rev=>{
   if(this.snapshot)throw new Error('工作区已经初始化')
   const old=this.legacy.status()
   if(old.error || old.configured!==Boolean(legacyAccess))throw new Error(old.error||'请先验证原工作区')
   const key=randomBytes(32),id=randomUUID()
   try{
    if(legacyAccess==='unlock')await this.legacy.unlock(value)
    if(legacyAccess==='migrate')await this.legacy.migrateAndUnlock(value)
    this.current(rev)
    const auth=keys?await this.hardwareAuth(keys,key,id):await this.passwordAuth(value,key,id)
    const documents:Documents={}
    for(const name of legacyFiles){
     this.current(rev)
     const path=join(this.directory,name)
     if(!existsSync(path))continue
     const st=lstatSync(path);if(!st.isFile()||st.size>32_000_000)throw new Error('旧工作区文件无效')
     let text=readFileSync(path,'utf8')
     if(name==='credentials-v1.json'||name==='snippets-v1.json'){
      const blob=JSON.parse(text)
      text=(await this.legacy.protector.decrypt(Buffer.from(blob.encrypted,'base64'))).result
     }
     checkContent(name,text)
     const plain=Buffer.from(text)
     try{documents[name]=seal(plain,key,aad(id,name))}finally{plain.fill(0)}
    }
    this.current(rev)
    this.save({version:1,id,auth,lockMinutes:legacyAccess?this.legacy.status().lockMinutes:minutes(timeout),documents,mac:''},key)
    return this.enter(key)
   }finally{key.fill(0);this.legacy.lock()}
  })
 }
 setup(value:string,timeout:unknown){return this.create(value,timeout,undefined)}
 setupHardware(keys:Pair,timeout:unknown){return this.create('',timeout,keys)}
 migrateAndUnlock(value:string){return this.create(value,5,undefined,'migrate')}
 unlock(value:string){
  if(!this.snapshot)return this.create(value,5,undefined,'unlock')
  return this.serialize(async rev=>{
   const s=this.snapshot!,key=await this.authorize(s,value,rev)
   try{return this.enter(key)}finally{key.fill(0)}
  })
 }
 setLockMinutes(value:unknown){return this.serialize(async()=>{this.assertUnlocked();this.save({...this.snapshot!,lockMinutes:minutes(value)},this.dataKey!);this.activity();return this.publish()})}
 changeMode(current:string,next:string|Pair){
  return this.serialize(async rev=>{
   this.assertUnlocked();const s=this.snapshot!,old=await this.authorize(s,current,rev),key=randomBytes(32)
   try{
    const auth=typeof next==='string'?await this.passwordAuth(next,key,s.id):await this.hardwareAuth(next,key,s.id)
    this.current(rev);this.assertUnlocked()
    const latest=this.snapshot!,documents:Documents={}
    for(const name of files){
     const blob=latest.documents[name];if(!blob)continue
     const plain=unseal(blob,old,aad(s.id,name))
     try{documents[name]=seal(plain,key,aad(s.id,name))}finally{plain.fill(0)}
    }
    const secrets=new Map<string,Sealed>()
    for (const [name,blob] of this.sessionSecrets) {
     const label=aad(s.id,name), plain=unseal(blob,old,label)
     try { secrets.set(name,seal(plain,key,label)) } finally { plain.fill(0) }
    }
    this.save({...latest,auth,documents},key)
    this.sessionSecrets=secrets
    return this.enter(key)
   }finally{old.fill(0);key.fill(0)}
  })
 }
 changePassword(current:string,next:string){return this.changeMode(current,next)}
 inspectBackup(file:string){return validate(JSON.parse(this.native.read(file)))}
 exportFile(destination:string){return this.serialize(async()=>{
  this.assertUnlocked()
  const snapshot=this.snapshot!
  verifyIntegrity(snapshot,this.dataKey!)
  this.native.write(destination,JSON.stringify(snapshot),true)
 })}
 importBackup(s:Snapshot,value:string){
  if(this.importing)throw new Error('正在导入数据库')
  this.importing=true
  return this.serialize(async rev=>{
  if(this.status().configured)this.assertUnlocked()
  const auth=this.snapshot?.auth
  if(auth?.mode==='yubikey'&&s.auth.mode==='yubikey'){
   const keys=s.auth.keys
   if(!auth.keys.every(k=>keys.some(b=>b.serial===k.serial&&b.public===k.public)))throw new Error('备份需要与当前库登记相同的主备钥匙')
  }
  const key=await this.authorize(s,value,rev)
  try{
   for(const name of files){const blob=s.documents[name];if(!blob)continue
    const plain=unseal(blob,key,aad(s.id,name));try{checkContent(name,plain.toString())}finally{plain.fill(0)}
   }
   this.current(rev);if(this.status().configured)this.assertUnlocked()
   this.save(s,key);this.sessionSecrets.clear();return this.lock()
  }finally{key.fill(0)}
 }).finally(()=>{this.importing=false})}
}
