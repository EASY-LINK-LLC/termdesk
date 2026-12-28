import { mergeBackupDocument, MergeKeys } from './mergeBackup'
import { apiVariablesDocument, readVariables } from './apiVariables'
import { apiDocument, readApiLibrary } from './apiLibrary'
import { readSources, sourcesDocument } from './dataSources/profiles'
import { teamDocument, readTeamProfiles } from './team/profiles'
import { vmrackDocument, readVmrackRecord } from './vmrack'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { derive, minutes, password, seal, unseal, validateLegacy, type Sealed } from './security'
import { databaseVersion, SecureNative, validKey, validPair, validStoredPair, type Pair, type HardwareKey } from './secureNative'
import { parseRootPasswords, rootPasswordDocument, sameServer } from './hostRootPasswords'
import { parseWorkspace, type Host } from '../shared/model'
import { approvalExpired, keyRoles, validKeyName, maxWorkspaceKeys, NEVER_LOCK, type KeyTarget, WorkspacePasswordError, type SecurityState, type LockMinutes } from '../shared/security'

import { fidoDocument, parseFidoCredentials } from './fidoCredentials'

import { rdpKeysDocument, parseRdpKeyProfiles } from '../shared/rdpKeys'

const files=['workspace-v1.json','credentials-v1.json','snippets-v1.json','known-hosts-v1.json','known-rdp-certificates-v1.json','host-systems-v1.json', fidoDocument, rootPasswordDocument, vmrackDocument, rdpKeysDocument, teamDocument, sourcesDocument, apiDocument, apiVariablesDocument] as const
export type FileName=typeof files[number]
type PasswordAuth={mode:'password';salt:string;key:Sealed}
type HardwareAuth={mode:'yubikey';keys:Pair;key:string;names?:Sealed;primaryVacant?:true}
type Auth=PasswordAuth|HardwareAuth
type Documents=Partial<Record<FileName,Sealed>>
interface Snapshot {version:1;id:string;auth:Auth;lockMinutes:LockMinutes;documents:Documents;mac:string}
export interface DocumentStore {read(name:FileName):string|undefined;write(name:FileName,content:string):void}
const aad=(id:string,label:string)=>'termdesk/workspace/v1/'+id+'/'+label
function keyIndex(keys:Pair,serial:number) {
 const index=keys.findIndex(key=>key.serial===serial)
 if(index<0)throw new Error('未登记此钥匙，请重新选择')
 return index
}
function keyName(value:unknown) {
 if(!validKeyName(value))throw new Error('请输入有效的钥匙名称')
 return value.trim()
}
function encryptNames(names:string[],count:number,key:Buffer,id:string) {
 if(!Array.isArray(names)||names.length!==count)throw new Error('钥匙名称与配对数量不一致')
 const plain=Buffer.from(JSON.stringify(Array.from(names,keyName)))
 try{return seal(plain,key,aad(id,'key-names'))}finally{plain.fill(0)}
}
function pairedKeys(auth:HardwareAuth,key:Buffer,id:string) {
 // Legacy two-key databases have no labels. Only reveal names after unlock.
 if(auth.names===undefined)return auth.keys.map(({serial},i)=>({
  serial,name:i===0?keyRoles.primary:i===1?keyRoles.backup:keyRoles.backup+' '+i
 }))

 const plain=unseal(auth.names,key,aad(id,'key-names'))
 try{
  const value=JSON.parse(plain.toString('utf8'))
  if(!Array.isArray(value)||value.length!==auth.keys.length)throw new Error('钥匙名称记录无效')
  return auth.keys.map(({serial},i)=>({serial,name:keyName(value[i])}))
 }finally{plain.fill(0)}
}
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
 else if(s.auth?.mode!=='yubikey'||!validStoredPair(s.auth.keys)||typeof s.auth.key!=='string'||s.auth.key.length>16384)throw new Error('数据库解锁配置无效')
 if(typeof s.mac!=='string'||Buffer.from(s.mac,'base64').length!==32)throw new Error('数据库校验信息无效')
 return s
}
function checkContent(name:FileName,text:string){
 if(Buffer.byteLength(text)>16_000_000)throw new Error('工作区记录超过容量限制')
 if(name==='credentials-v1.json'||name==='snippets-v1.json')validateLegacy(text,name)
 else if(name===rdpKeysDocument)parseRdpKeyProfiles(text)
 else if(name===apiVariablesDocument)readVariables(text)
 else if(name===apiDocument)readApiLibrary(text)
 else if(name===sourcesDocument)readSources(text)
 else if(name===teamDocument)readTeamProfiles(text)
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
 private fileVersion?:string
 private sessionSecrets = new Map<string,Sealed>()
 private dataKey?:Buffer
 private failure?:string
 private revision=0
 private activityTime=0
 private queue:Promise<unknown>=Promise.resolve()
 private controller=new AbortController()
 private importing=false
 private failures=0
 constructor(private directory:string,private native:SecureNative,private changed:(value:SecurityState)=>void){
  this.file=join(directory,'termdesk.db')
 }
 async initialize(){
  mkdirSync(this.directory,{recursive:true,mode:0o700})
  try{
   if(lstatSync(this.file,{throwIfNoEntry:false})){
    this.fileVersion=databaseVersion(this.file)
    this.snapshot=validate(JSON.parse(this.native.read(this.file)))
   }
  }catch{this.failure='无法读取 TermDesk 数据库，请恢复完整备份后重试。'}
 }
 status():SecurityState{
  if(this.failure)return {configured:true,locked:true,lockMinutes:5,error:this.failure}
  if(!this.snapshot)return {configured:false,locked:true,lockMinutes:5}
  const {auth,id,lockMinutes}=this.snapshot
  return {configured:true,locked:!this.dataKey,lockMinutes,mode:auth.mode,
   primaryVacant:!!this.dataKey && auth.mode==='yubikey' && !!auth.primaryVacant,
   pairedKeys:this.dataKey && auth.mode==='yubikey'?pairedKeys(auth,this.dataKey,id):undefined}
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
 // Only an authenticated workspace can opt out of automatic locking.
 get autoLockDisabled(){return !!this.dataKey&&this.snapshot?.lockMinutes===NEVER_LOCK}
 checkIdle(){if(this.dataKey&&this.snapshot&&!this.autoLockDisabled&&Date.now()-this.activityTime>=this.snapshot.lockMinutes*60000)this.lock()}
 activity(){this.checkIdle();if(this.dataKey)this.activityTime=Date.now()}
 cancel(){this.controller.abort();this.controller=new AbortController();this.revision++}
 lock(){this.cancel();this.dataKey?.fill(0);this.dataKey=undefined;return this.publish()}
 private enter(key:Buffer){this.dataKey?.fill(0);this.dataKey=Buffer.from(key);this.activityTime=Date.now();this.failures=0;return this.publish()}
 private save(s:Snapshot,key:Buffer){
  const next={...s,mac:sign(s,key).toString('base64')}
  this.fileVersion=this.native.write(this.file,JSON.stringify(next),!this.snapshot,this.fileVersion)
  this.snapshot=next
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
  this.commitDocuments(changes)
 }
 private commitDocuments(changes:ReadonlyArray<readonly [FileName,string]>){
  this.assertUnlocked()
  const snapshot=this.snapshot!,documents={...snapshot.documents}
  const updates = new Map(changes)
  const workspace = updates.get('workspace-v1.json')
  if (!this.importing && workspace && documents[rootPasswordDocument] && !updates.has(rootPasswordDocument)) {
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
 async pair(exclude?:Pair):Promise<HardwareKey>{
  const signal=this.controller.signal
  const key=await this.native.hardware('pair',signal,exclude) as HardwareKey
  if(signal.aborted||!validKey(key))throw new Error('PIV 84 配对失败')
  return key
 }
 private async hardwareAuth(keys:Pair,key:Buffer,id:string,names?:string[]):Promise<HardwareAuth>{
  const previousCount=this.snapshot?.auth.mode==='yubikey'?this.snapshot.auth.keys.length:0
  if(!validPair(keys,previousCount))throw new Error('请登记 1 至 '+maxWorkspaceKeys+' 把不同的 YubiKey')
  const wrapped=await this.native.hardware('seal',this.controller.signal,keys,key,Buffer.from(aad(id,'hardware')),{previousCount})
  const prefix=keys.length===1?'v4:':keys.length===2?'v3:':'v5:'+String.fromCharCode(keys.length)
  if(typeof wrapped!=='string'||wrapped.length>16384||!Buffer.from(wrapped,'base64').subarray(0,prefix.length).equals(Buffer.from(prefix)))throw new Error('硬件密钥封装失败')
  return {mode:'yubikey',keys,key:wrapped,...(names?{names:encryptNames(names,keys.length,key,id)}:{})}
 }
 private async authorize(s:Snapshot,value:string,revision:number,signal=this.controller.signal){
  let key:Buffer
  if(s.auth.mode==='password'){
   password(value)
   if(this.failures)await new Promise(r=>setTimeout(r,Math.min(1000,this.failures*150)))
   const wrap=await derive(value,Buffer.from(s.auth.salt,'base64'))
   try{key=unseal(s.auth.key,wrap,aad(s.id,'password'))}catch{this.failures++;throw new WorkspacePasswordError('主密码错误或数据库已损坏')}finally{wrap.fill(0)}
  }else{
   const result=await this.native.hardware('open',signal,s.auth.keys,Buffer.from(s.auth.key,'base64'),Buffer.from(aad(s.id,'hardware')),{primaryVacant:s.auth.primaryVacant})
   if(typeof result!=='string')throw new Error('YubiKey 解锁失败')
   key=Buffer.from(result,'base64')
  }
  try{this.current(revision);verifyIntegrity(s,key)
   if(s.auth.mode==='yubikey')pairedKeys(s.auth,key,s.id)
   return key}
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
 private create(value:string,timeout:unknown,keys?:Pair,names?:string[]){
  return this.serialize(async rev=>{
   if(this.snapshot)throw new Error('工作区已经初始化')
   const key=randomBytes(32),id=randomUUID()
   try{
    const auth=keys?await this.hardwareAuth(keys,key,id,names):await this.passwordAuth(value,key,id)
    this.current(rev)
    this.save({version:1,id,auth,lockMinutes:minutes(timeout),documents:{},mac:''},key)
    return this.enter(key)
   }finally{key.fill(0)}
  })
 }
 setup(value:string,timeout:unknown){return this.create(value,timeout)}
 setupHardware(keys:Pair,timeout:unknown,names?:string[]){return this.create('',timeout,keys,names)}
 unlock(value:string){
  return this.serialize(async rev=>{
   if(!this.snapshot)throw new Error('工作区尚未初始化')
   const s=this.snapshot,key=await this.authorize(s,value,rev)
   try{return this.enter(key)}finally{key.fill(0)}
  })
 }
 setLockMinutes(value:unknown){return this.serialize(async()=>{
  this.assertUnlocked()
  this.save({...this.snapshot!,lockMinutes:minutes(value)},this.dataKey!)
  this.activityTime=Date.now()
  return this.publish()
 })}
 // Build the full replacement off to the side. Nothing in the active session
 // changes until the database has been written and read back successfully.
 private async rotate(revision:number,next:string|Pair,names?:string[],signal?:AbortSignal,primaryVacant=false) {
  const key=randomBytes(32),id=this.snapshot!.id
  try {
   const auth=typeof next==='string'?await this.passwordAuth(next,key,id):await this.hardwareAuth(next,key,id,names)
   if(auth.mode==='yubikey' && primaryVacant)auth.primaryVacant=true
   this.current(revision);this.assertUnlocked();signal?.throwIfAborted()
   const latest=this.snapshot!,documents:Documents={}
   const rekey=(blob:Sealed,label:string)=>{
    const context=aad(id,label),plain=unseal(blob,this.dataKey!,context)
    try{return seal(plain,key,context)}finally{plain.fill(0)}
   }
   for(const name of files){
    const blob=latest.documents[name]
    if(blob)documents[name]=rekey(blob,name)
   }
   const secrets=new Map<string,Sealed>()
   for(const [label,blob] of this.sessionSecrets)secrets.set(label,rekey(blob,label))
   this.save({...latest,auth,documents},key)
   this.sessionSecrets=secrets
   return this.enter(key)
  }finally{key.fill(0)}
 }
 changeMode(current:string,next:string|Pair,names?:string[]){
  return this.serialize(async rev=>{
   this.assertUnlocked()
   const s=this.snapshot!
   if(s.auth.mode==='yubikey' && typeof next!=='string')throw new Error('请在 YubiKey 管理中添加或移除钥匙')
   const old=await this.authorize(s,current,rev)
   old.fill(0)
   return this.rotate(rev,next,names)
  })
 }
 changePassword(current:string,next:string){return this.changeMode(current,next)}
 private hardwareSettings() {
  this.assertUnlocked()
  const {auth,id}=this.snapshot!
  if(auth.mode!=='yubikey')throw new Error('请先启用 YubiKey')
  return {auth,id,names:pairedKeys(auth,this.dataKey!,id).map(item=>item.name)}
 }
 renameKey(serial:number,name:string) {
  return this.serialize(async()=>{
   const {auth,id,names}=this.hardwareSettings()
   const index=keyIndex(auth.keys,serial)
   names[index]=keyName(name)
   const updated={...auth,names:encryptNames(names,auth.keys.length,this.dataKey!,id)}
   this.save({...this.snapshot!,auth:updated},this.dataKey!)
   this.publish()
  })
 }
 // Keep the authorization in the owning main-process flow. A changed auth
 // object invalidates it without invalidating ordinary document edits.
 private async approveChange(revision:number,signal:AbortSignal,value:string) {
  this.assertUnlocked()
  signal.throwIfAborted()
  const snapshot=this.snapshot!
  const key=await this.authorize(snapshot,value,revision,AbortSignal.any([signal,this.controller.signal]))
  key.fill(0)
  const expires=performance.now()+60_000
  const auth=snapshot.auth
  const check=()=>{
   signal.throwIfAborted()
   this.current(revision);this.assertUnlocked()
   if(this.snapshot!.auth!==auth)throw new Error('配对已更改，请重新操作')
   if(performance.now()>=expires)throw new Error(approvalExpired)
  }
  check()
  return check
 }
 prepareHardwareSwitch(current:string,signal:AbortSignal) {
  return this.serialize(async revision=>{
   this.assertUnlocked()
   if(this.snapshot!.auth.mode!=='password')throw new Error('当前工作区不使用主密码')
   const check=await this.approveChange(revision,signal,current)
   return {check,commit:(keys:Pair,names:string[])=>this.serialize(async rev=>{
    check()
    return this.rotate(rev,keys,names,signal)
   })}
  })
 }
 preparePasswordSwitch(signal:AbortSignal) {
  return this.serialize(async revision=>{
   this.hardwareSettings()
   const check=await this.approveChange(revision,signal,'')
   return (next:string)=>this.serialize(async rev=>{
    check()
    password(next)
    return this.rotate(rev,next,undefined,signal)
   })
  })
 }
 prepareKeyChange(target:KeyTarget,signal:AbortSignal) {
  return this.serialize(async revision=>{
   const {auth,names}=this.hardwareSettings()
   if(auth.keys.length>=maxWorkspaceKeys)throw new Error('钥匙已达上限')
   if(target!=='add' && !(target==='addPrimary' && auth.primaryVacant))throw new Error('无效的添加操作')
   const index=target==='add'?auth.keys.length:0
   const check=await this.approveChange(revision,signal,'')
   const role=index===0?'primary':'backup'
   let candidate:HardwareKey|undefined
   return {
    role,
    register:async()=>{
     check()
     candidate=undefined
     const key=await this.pair(auth.keys)
     check()
     if(auth.keys.some(old=>old.serial===key.serial||old.public===key.public))throw new Error('请插入尚未配对的新 YubiKey')
     candidate=key
     return key.serial
    },
    commit:(name:string)=>this.serialize(async rev=>{
     check()
     if(!candidate)throw new Error('请先验证新钥匙')
     const keys=[...auth.keys]
     keys.splice(index,0,candidate)
     if(!validPair(keys,auth.keys.length))throw new Error('配对信息无效')
     const updated=[...names]
     updated.splice(index,0,keyName(name))
     await this.rotate(rev,keys,updated,signal,target==='add' && !!auth.primaryVacant)
    })
   }
  })
 }
 removeKey(serial:number,signal:AbortSignal) {
  return this.serialize(async revision=>{
   const {auth,names}=this.hardwareSettings()
   const index=keyIndex(auth.keys,serial)
   if(auth.keys.length===1)throw new Error('至少保留一把钥匙')
   const order=auth.keys.map((_,i)=>i).filter(i=>i!==index)
   const vacant=!!auth.primaryVacant || index===0
   const retained=order.map(i=>auth.keys[i])
   if(!validPair(retained,auth.keys.length))throw new Error('保留的配对信息无效')
   // Verify with the current roster before sealing to the remaining keys.
   const check=await this.approveChange(revision,signal,'')
   check()
   const labels=order.map((from,to)=>{
    const label=names[from]
    from+=Number(!!auth.primaryVacant)
    to+=Number(vacant)
    const original=from===0?keyRoles.primary:keyRoles.backup+' '+from
    if(from===to || (label!==original && !(from===1 && label===keyRoles.backup)))return label
    return to===0?keyRoles.primary:keyRoles.backup+' '+to
   })
   await this.rotate(revision,retained,labels,signal,vacant)
  })
 }
 inspectBackup(file:string){return validate(JSON.parse(this.native.read(file)))}
 exportFile(destination:string){return this.serialize(async()=>{
  this.assertUnlocked()
  const snapshot=this.snapshot!
  verifyIntegrity(snapshot,this.dataKey!)
  // Session variables stay local even when the saved request templates are exported.
  const backup={...snapshot,documents:{...snapshot.documents}}
  delete backup.documents[apiVariablesDocument]
  backup.mac=sign(backup,this.dataKey!).toString('base64')
  this.native.write(destination,JSON.stringify(backup),true)
 })}
 importBackup(s:Snapshot,value:string){
  if(this.importing)throw new Error('正在导入数据库')
  const merging=this.status().configured
  this.importing=true
  return this.serialize(async rev=>{
  if(this.status().configured!==merging)throw new Error('工作区状态已变化，请重新导入')
  if(merging)this.assertUnlocked()
  // Authorize the source independently. A merge never imports its auth or key labels.
  const key=await this.authorize(s,value,rev)
  try{
   const changes=new Map<FileName,string>()
   const merge:import('../shared/security').MergeSummary={added:0,skipped:0,removed:0,conflicts:0,details:[]}
   const keys=new MergeKeys()
   const hosts=new Map<string,Host>()
   const mergeFile=(name:FileName)=>{
    const blob=s.documents[name]
    const local=merging?this.read(name):undefined
    let incoming:string
    if(blob){
     const plain=unseal(blob,key,aad(s.id,name))
     try{
      incoming=plain.toString('utf8')
      checkContent(name,incoming)
     }finally{plain.fill(0)}
    }else if(local && name===fidoDocument)incoming='{"version":1,"entries":[]}'
    else if(local && name===rootPasswordDocument)incoming='[]'
    else if(local && name==='credentials-v1.json')incoming='{"entries":[],"bindings":[]}'
    else return
    if(merging){
     const merged=mergeBackupDocument(name,local,incoming,hosts,merge,keys)
     if(merged!==local)changes.set(name,merged)
    }
   }
   // Resolve the final host list before considering either set of references.
   mergeFile('workspace-v1.json')
   if(merging){
    const workspace=changes.get('workspace-v1.json')??this.read('workspace-v1.json')
    if(workspace)for(const host of parseWorkspace(JSON.parse(workspace)).hosts)hosts.set(host.id,host)
   }
   mergeFile(fidoDocument)
   mergeFile('credentials-v1.json')
   for(const name of files)if(name!=='workspace-v1.json'&&name!==fidoDocument&&name!=='credentials-v1.json')mergeFile(name)
   this.current(rev)
   if(merging){
    this.assertUnlocked()
    if(changes.size)this.commitDocuments([...changes])
    return {...this.status(),merge}
   }
   this.save(s,key)
   return this.enter(key)
  }finally{key.fill(0)}
 }).finally(()=>{this.importing=false})}
}
