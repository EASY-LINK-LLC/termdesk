import { validFidoAlternates, isFidoReference } from '../shared/vault'
import { createCipheriv, createHmac, createDecipheriv, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { LOCK_MINUTES, NEVER_LOCK, type LockMinutes, type SecurityState } from '../shared/security'
import { parseSnippets } from '../shared/snippets'
import type { Protector } from './vault'

const CONFIG_PREFIX='TermDesk-Security-v1:'
const DATA_PREFIX='TermDesk-Master-v1:'
const WRAP_AAD='termdesk:master:key:v1',DATA_AAD='termdesk:master:data:v1'
const KDF={name:'scrypt',N:32768,r:8,p:3,maxmem:64*1024*1024} as const
const MAX_PLAIN=16_000_000,MAX_ENVELOPE=32_000_000
const messages={
 locked:'应用已锁定，请输入主密码解锁',cancelled:'应用已锁定，操作已取消，请重新解锁',
 setup:'请先设置主密码',exists:'主密码已设置，请使用同一主密码解锁并继续完成迁移',
 password:'主密码须为 8–1024 个字符',minutes:'自动锁定时间仅支持 1、5、10 或 30 分钟，也可选择「从不」',
 wrong:'主密码错误，请重试',
 config:'安全配置无法读取或解密，原文件已保留',
 save:'安全配置保存失败，原配置已保留',committed:'安全配置已写入，但磁盘同步失败；请使用最新设置的主密码解锁并重试',data:'加密数据无法解密或格式损坏，原文件已保留',
 migration:'加密数据校验未通过，原文件已保留',
 legacy:'此工作区仍由旧版系统密钥保护，请在原设备用 0.1.15 完成迁移后再打开。',
 migrateAction:'请输入原主密码，点击「迁移并解锁」。',
 systemKey:'无法读取旧版系统密钥。请在原 Windows 设备上使用原账号，并保留原工作区的 Local State。',
 orphan:'检测到已有加密库，但缺少配套安全配置。请恢复原配置后重试。',
}
class SecurityError extends Error {}
interface Sealed { iv:string;tag:string;ciphertext:string }
interface Configuration {
 version:1;kind:'termdesk-master-config';lockMinutes:LockMinutes
 kdf:{name:'scrypt';N:32768;r:8;p:3;salt:string};wrappedKey:Sealed
}
function fail(message:string):never{throw new SecurityError(message)}
function minutes(value:unknown):LockMinutes{if(typeof value!=='number'||!LOCK_MINUTES.includes(value as LockMinutes))fail(messages.minutes);return value as LockMinutes}
function password(value:unknown):asserts value is string{if(typeof value!=='string'||value.length>2048)fail(messages.password);const count=Array.from(value).length;if(count<8||count>1024)fail(messages.password)}
function decoded(value:unknown,length?:number,empty=false):Buffer{
 if(typeof value!=='string'||(!value&&!empty)||value.length>MAX_ENVELOPE||value&&!/^[A-Za-z0-9+/]+={0,2}$/.test(value))throw Error()
 const buffer=Buffer.from(value,'base64')
 if(buffer.toString('base64')!==value||length!==undefined&&buffer.length!==length)throw Error()
 return buffer
}
function validateSealed(value:unknown,key=false):asserts value is Sealed{
 if(!value||typeof value!=='object')throw Error()
 const item=value as Sealed
 decoded(item.iv,12);decoded(item.tag,16);decoded(item.ciphertext,key?32:undefined,true)
}
function seal(value:Buffer,key:Buffer,aad:string):Sealed{
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv)
 cipher.setAAD(Buffer.from(aad))
 const encrypted=Buffer.concat([cipher.update(value),cipher.final()])
 return{iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:encrypted.toString('base64')}
}
function unseal(value:Sealed,key:Buffer,aad:string):Buffer{
 validateSealed(value)
 const decipher=createDecipheriv('aes-256-gcm',key,decoded(value.iv,12))
 decipher.setAAD(Buffer.from(aad));decipher.setAuthTag(decoded(value.tag,16))
 const partial=decipher.update(decoded(value.ciphertext,undefined,true))
 try{return Buffer.concat([partial,decipher.final()])}finally{partial.fill(0)}
}
async function derive(value:string,salt:Buffer):Promise<Buffer>{
 const input=Buffer.from(value,'utf8')
 try{return await new Promise<Buffer>((resolve,reject)=>scrypt(input,salt,32,KDF,(error,key)=>error?reject(error):resolve(key)))}catch{fail('主密码处理失败，请重试')}finally{input.fill(0)}
}
function dataPayload(plain:string,key:Buffer):string{
 const input=Buffer.from(plain,'utf8')
 try{if(input.length>MAX_PLAIN)fail(messages.data);return DATA_PREFIX+JSON.stringify({version:1,kind:'termdesk-master-data',...seal(input,key,DATA_AAD)})}finally{input.fill(0)}
}
function dataPlain(payload:string,key:Buffer):string{
 if(!payload.startsWith(DATA_PREFIX))fail(messages.data)
 const value=JSON.parse(payload.slice(DATA_PREFIX.length))
 if(value?.version!==1||value.kind!=='termdesk-master-data')fail(messages.data)
 const result=unseal(value,key,DATA_AAD)
 try{if(result.length>MAX_PLAIN)fail(messages.data);return result.toString('utf8')}finally{result.fill(0)}
}
function validateConfiguration(value:unknown):Configuration{
 const config=value as Configuration
 if(!config||config.version!==1||config.kind!=='termdesk-master-config'||!config.kdf||config.kdf.name!=='scrypt'||config.kdf.N!==KDF.N||config.kdf.r!==KDF.r||config.kdf.p!==KDF.p)throw Error()
 minutes(config.lockMinutes);decoded(config.kdf.salt,16);validateSealed(config.wrappedKey,true)
 return config
}
type KeyRecord={kind:string;fingerprint?:string;username?:string}
export function validKeyGroup(primary:unknown,others:unknown,entries:Map<string,KeyRecord>){
 if(isFidoReference(primary))return validFidoAlternates(primary,others)
 if(typeof primary!=='string'||!Array.isArray(others)||others.length>=entries.size)return false
 const first=entries.get(primary)
 if(first?.kind!=='key')return false
 const fingerprints=new Set<string>()
 for(const id of [primary,...others]){
  const entry=entries.get(id)
  if(isFidoReference(id)||entry?.kind!=='key'||!entry.fingerprint||fingerprints.has(entry.fingerprint)||
     (others.length&&(!entry.username||entry.username!==first.username)))return false
  fingerprints.add(entry.fingerprint)
 }
 return true
}
function validateLegacy(plain:string,file:string){
 if(Buffer.byteLength(plain)>MAX_PLAIN)throw Error()
 const data=JSON.parse(plain)
 if(!data||data.version!==1||!Array.isArray(data.entries))throw Error()
 if(basename(file).includes('credential')){
  if(!Array.isArray(data.bindings)||data.entries.length>256||data.bindings.length>5000)throw Error()
  const text=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max
  const ids=new Map<string,KeyRecord>(),bound=new Set<string>()
  for(const entry of data.entries){
   if(!entry||!text(entry.id,64)||ids.has(entry.id)||!text(entry.name,120)||!['password','key'].includes(entry.kind)||!Number.isFinite(entry.created))throw Error()
   if(entry.revision!==undefined&&(!Number.isSafeInteger(entry.revision)||entry.revision<0))throw Error()
   if(entry.username!==undefined&&(!text(entry.username,256)||!entry.username.trim()))throw Error()
   if(entry.kind==='password'&&!text(entry.password,8192)||entry.kind==='key'&&(!text(entry.privateKey,1048576)||!text(entry.publicKey,16384)||!text(entry.fingerprint,128)||!text(entry.algorithm,128))||entry.passphrase!==undefined&&!text(entry.passphrase,8192))throw Error()
   ids.set(entry.id,entry)
  }
  for(const binding of data.bindings){if(!binding||!text(binding.hostId,256)||binding.alternates!==undefined&&!validKeyGroup(binding.credential,binding.alternates,ids)||bound.has(binding.hostId)||!text(binding.endpoint,64)||(!ids.has(binding.credential)&&!isFidoReference(binding.credential))||!text(binding.name,256)||!text(binding.address,256))throw Error();bound.add(binding.hostId)}
 }else parseSnippets(data.entries)
}

export class SecurityManager {
 private legacyConfig:Buffer|null=null
 private configuration:Configuration|null=null
 private configured=false
 private initialized=false
 private error:string|undefined
 private pendingMigration=false
 private configMac:Buffer|null=null
 private dataKey:Buffer|null=null
 private revision=0
 private lastActivity=0
 private failures=0
 private queue:Promise<unknown>=Promise.resolve()
 readonly protector:Protector
 constructor(private file:string,private protectedFiles:string[],private changed?:(state:SecurityState)=>void,private now:()=>number=Date.now,private readonly decryptLegacy?: (encrypted:Buffer)=>Promise<{result:string}>){
  this.protector={available:()=>this.available(),encrypt:value=>this.encrypt(value),decrypt:value=>this.decrypt(value)}
 }
 private serial<T>(operation:()=>Promise<T>):Promise<T>{const task=this.queue.then(operation);this.queue=task.catch(()=>{});return task}
 whenIdle(){return this.queue}
 private get requiresMigration(){return Boolean(this.decryptLegacy && (this.legacyConfig || this.pendingMigration))}
 status():SecurityState{return{configured:this.configured,locked:!this.dataKey,lockMinutes:this.configuration?.lockMinutes??5,...(this.requiresMigration?{migrationRequired:true}:{}),...(this.error?{error:this.error}:{})}}
 private publish(){try{this.changed?.(this.status())}catch{/* A renderer notification cannot invalidate a committed write. */}}
 private current(revision:number){if(revision!==this.revision)fail(messages.cancelled)}
 private unlocked(revision:number){this.current(revision);this.assertUnlocked();this.current(revision)}
 assertUnlocked(){this.checkIdle();if(!this.dataKey)fail(this.error&&!this.configuration?this.error:this.configured?messages.locked:messages.setup)}
 activity(){this.checkIdle();if(this.dataKey)this.lastActivity=this.now()}
 checkIdle(){
  const timeout=this.configuration?.lockMinutes??5
  if(this.dataKey&&timeout!==NEVER_LOCK&&this.now()-this.lastActivity>=timeout*60_000)this.lock()
 }
 lock():SecurityState{this.revision++;this.dataKey?.fill(0);this.dataKey=null;this.publish();return this.status()}
 initialize(){return this.serial(()=>this.load())}
 private async load(){
  if(this.initialized)return
  this.initialized=true
  try{
   let content:string
   try{const info=await lstat(this.file);this.configured=true;if(!info.isFile()||info.size>64_000)throw Error();content=await readFile(this.file,'utf8')}
   catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){this.configured=false
    for(const file of this.protectedFiles){
     try{await lstat(file);this.configured=true;fail(messages.orphan)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
    }
    return}this.configured=true;throw error}
   const envelope=JSON.parse(content)
   if(envelope?.kind!=='termdesk-security')throw Error()
   if(envelope.version===1){
    if(!this.decryptLegacy)fail(messages.legacy)
    this.legacyConfig=decoded(envelope.encrypted)
   }
   else if(envelope.version===2 && typeof envelope.pendingMigration==='boolean'){
    const config=validateConfiguration(envelope.config)
    this.configMac=decoded(envelope.mac,32)
    this.pendingMigration=envelope.pendingMigration
    this.configuration=config
   }else throw Error()
   this.error=undefined
  }catch(error){this.error=error instanceof SecurityError?error.message:messages.config}
  finally{this.publish()}
 }
 private async atomic(file:string,content:string,revision:number,committed?:()=>void){
  const temporary=file+'.'+randomUUID()+'.tmp'
  try{
   this.current(revision);await mkdir(dirname(file),{recursive:true});this.current(revision)
   const output=await open(temporary,'wx',0o600)
   try{await output.writeFile(content);await output.sync()}finally{await output.close()}
   this.current(revision)
   await rename(temporary,file)
   // A lock can race rename: keep the committed configuration recoverable in memory.
   committed?.()
   // Windows does not support opening directories for fsync; the file itself is synced above.
   if(process.platform!=='win32'){
    try{const directory=await open(dirname(file),'r');try{await directory.sync()}finally{await directory.close()}}
    catch{fail(committed?messages.committed:messages.migration)}
   }
   this.current(revision)
  }finally{await unlink(temporary).catch(()=>{})}
 }
 private mac(config:Configuration,pending:boolean,key:Buffer){
  return createHmac('sha256',key).update('termdesk:master:config:v2').update(JSON.stringify([config,pending])).digest()
 }
 private async persist(config:Configuration,revision:number,key:Buffer,pending=false){
  this.current(revision)
  const mac=this.mac(config,pending,key)
  try{
   await this.atomic(this.file,JSON.stringify({version:2,kind:'termdesk-security',config,pendingMigration:pending,mac:mac.toString('base64')}),revision,()=>{
    this.configuration=config;this.legacyConfig=null;this.configured=true;this.configMac=mac;this.pendingMigration=pending;this.error=undefined
    if(revision!==this.revision)this.publish()
   })
  }catch(error){if(error instanceof SecurityError){if(error.message===messages.committed){this.error=error.message;this.publish()}throw error}fail(messages.save)}
 }
 private async validateStores(key:Buffer,revision:number,convertLegacy=false){
  const updates:{file:string;content:string}[]=[]
  for(const file of new Set(this.protectedFiles)){
   this.current(revision)
   let content:string
   try{const info=await lstat(file);this.current(revision);if(!info.isFile()||info.size>MAX_ENVELOPE)throw Error();content=await readFile(file,'utf8');this.current(revision)}
   catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error}
   const envelope=JSON.parse(content)
   if(envelope?.version!==1||envelope.protection!==undefined&&!['master-v1','master-v2'].includes(envelope.protection))throw Error()
   const encrypted=decoded(envelope.encrypted)
   if(encrypted.subarray(0,DATA_PREFIX.length).toString()===DATA_PREFIX){
    validateLegacy(dataPlain(encrypted.toString('utf8'),key),file)
    continue
   }
   if(!convertLegacy)fail(messages.legacy)
   if(envelope.protection==='master-v2')fail(messages.data)
   const result=await this.readSystemCiphertext(encrypted,revision)
   const wrapped=result.startsWith(DATA_PREFIX)
   if(!wrapped && envelope.protection==='master-v1')fail(messages.data)
   const plain=wrapped?dataPlain(result,key):result
   validateLegacy(plain,file)
   const payload=wrapped?result:dataPayload(plain,key)
   const converted=JSON.stringify({version:1,protection:'master-v2',encrypted:Buffer.from(payload).toString('base64')})
   if(Buffer.byteLength(converted)>MAX_ENVELOPE)fail(messages.data)
   updates.push({file,content:converted})
  }
  return updates
 }
 private async readSystemCiphertext(encrypted:Buffer,revision:number){
  this.current(revision)
  try{
   const {result}=await this.decryptLegacy!(encrypted)
   this.current(revision)
   return result
  }catch{this.current(revision);fail(messages.systemKey)}
 }
 private async migration(key:Buffer,revision:number){
  try{await this.validateStores(key,revision);this.current(revision)}
  catch(error){if(revision!==this.revision)fail(messages.cancelled);this.error=error instanceof SecurityError?error.message:messages.migration;this.publish();if(error instanceof SecurityError&&error.message===messages.cancelled)throw error;fail(this.error)}
 }
 private install(key:Buffer,revision:number){this.current(revision);this.dataKey?.fill(0);this.dataKey=Buffer.from(key);this.lastActivity=this.now();this.failures=0;this.error=undefined;this.publish()}
 private async verify(value:string,revision:number,config=this.configuration):Promise<Buffer>{
  if(!config)fail(this.error||messages.setup)
  if(this.failures)await new Promise(resolve=>setTimeout(resolve,Math.min(1000,100*2**Math.min(this.failures-1,3))))
  this.current(revision)
  let wrapping:Buffer|undefined
  try{
   wrapping=await derive(value,decoded(config.kdf.salt,16));this.current(revision)
   try{const key=unseal(config.wrappedKey,wrapping,WRAP_AAD);if(key.length!==32){key.fill(0);throw Error()}return key}
   catch{this.failures++;return fail(messages.wrong)}
  }finally{wrapping?.fill(0)}
 }
 setup(value:string,lockMinutes:unknown):Promise<SecurityState>{
  const revision=this.revision
  return this.serial(async()=>{
   await this.load();this.current(revision)
   if(this.configured)fail(this.configuration?messages.exists:this.error||messages.config)
   password(value);const selectedMinutes=minutes(lockMinutes)
   const key=randomBytes(32),salt=randomBytes(16)
   let wrapping:Buffer|undefined
   try{
    wrapping=await derive(value,salt);this.current(revision)
    const config:Configuration={version:1,kind:'termdesk-master-config',lockMinutes:selectedMinutes,kdf:{name:'scrypt',N:32768,r:8,p:3,salt:salt.toString('base64')},wrappedKey:seal(key,wrapping,WRAP_AAD)}
    await this.persist(config,revision,key)
    await this.migration(key,revision)
    this.install(key,revision);return this.status()
   }finally{key.fill(0);salt.fill(0);wrapping?.fill(0)}
  })
 }
 unlock(value:string):Promise<SecurityState>{
  const revision=this.revision
  return this.serial(async()=>{
   await this.load();this.current(revision);password(value)
   if(this.requiresMigration)fail(messages.migrateAction)
   if(!this.configuration)fail(this.error||messages.setup)
   const key=await this.verify(value,revision)
   try{
    this.current(revision)
    if(this.configMac&&!timingSafeEqual(this.configMac,this.mac(this.configuration,this.pendingMigration,key)))fail(messages.config)
    await this.migration(key,revision)
    if(this.pendingMigration)await this.persist(this.configuration,revision,key)
    this.install(key,revision);return this.status()}finally{key.fill(0)}
  })
 }
 migrateAndUnlock(value:string):Promise<SecurityState>{
  const revision=this.revision
  return this.serial(async()=>{
   await this.load();this.current(revision);password(value)
   if(!this.requiresMigration || this.dataKey)fail('当前工作区无需迁移')
   // Another process may have completed migration since this lock screen opened.
   const info=await lstat(this.file)
   if(!info.isFile()||info.size>64_000)fail(messages.config)
   const disk=JSON.parse(await readFile(this.file,'utf8'))
   if(disk.kind!=='termdesk-security' || (this.legacyConfig
    ? disk.version!==1 || disk.encrypted!==this.legacyConfig.toString('base64')
    : disk.version!==2 || disk.mac!==this.configMac?.toString('base64') ||
      disk.pendingMigration!==true || JSON.stringify(disk.config)!==JSON.stringify(this.configuration))){
    fail('安全配置已变更，请重启 TermDesk 后重试')
   }
   let config=this.configuration
   if(this.legacyConfig){
    const result=await this.readSystemCiphertext(this.legacyConfig,revision)
    try{
     if(!result.startsWith(CONFIG_PREFIX))throw Error()
     config=validateConfiguration(JSON.parse(result.slice(CONFIG_PREFIX.length)))
    }catch{fail(messages.config)}
   }
   if(!config)fail(messages.config)
   const key=await this.verify(value,revision,config)
   try{
    this.current(revision)
    if(this.configMac&&!timingSafeEqual(this.configMac,this.mac(config,this.pendingMigration,key)))fail(messages.config)
    // Preflight every store before writing. Keep the old config and data key
    // until all stores are converted, so an interrupted run can resume.
    const updates=await this.validateStores(key,revision,true)
    for(const update of updates)await this.atomic(update.file,update.content,revision)
    await this.persist(config,revision,key)
    this.install(key,revision)
    return this.status()
   }catch(error){
    this.current(revision)
    if(error instanceof SecurityError)throw error
    fail('迁移未完成。请检查工作区文件和磁盘空间，然后用原主密码重试。')
   }finally{key.fill(0)}
  })
 }
 setLockMinutes(value:unknown):Promise<SecurityState>{
  const revision=this.revision
  return this.serial(async()=>{
   this.unlocked(revision);const selectedMinutes=minutes(value)
   if(!this.configuration)fail(messages.setup)
   this.lastActivity=this.now()
   await this.persist({...this.configuration,lockMinutes:selectedMinutes},revision,this.dataKey!)
   this.unlocked(revision);this.lastActivity=this.now();this.publish();return this.status()
  })
 }
 changePassword(current:string,next:string):Promise<SecurityState>{
  const revision=this.revision
  return this.serial(async()=>{
   this.unlocked(revision);password(current);password(next)
   const key=await this.verify(current,revision)
   let wrapping:Buffer|undefined
   const salt=randomBytes(16)
   try{
    this.unlocked(revision)
    if(!this.dataKey||!timingSafeEqual(key,this.dataKey))fail(messages.config)
    wrapping=await derive(next,salt);this.unlocked(revision)
    const config:Configuration={...this.configuration!,kdf:{name:'scrypt',N:32768,r:8,p:3,salt:salt.toString('base64')},wrappedKey:seal(key,wrapping,WRAP_AAD)}
    await this.persist(config,revision,key);this.unlocked(revision);this.failures=0;this.lastActivity=this.now();this.publish();return this.status()
   }finally{key.fill(0);salt.fill(0);wrapping?.fill(0)}
  })
 }
 private async available(){
  this.checkIdle();return Boolean(this.dataKey)
 }
 private async encrypt(value:string):Promise<Buffer>{
  this.assertUnlocked()
  return Buffer.from(dataPayload(value,this.dataKey!))
 }
 private async decrypt(value:Buffer):Promise<{result:string}>{
  this.assertUnlocked()
  try{return {result:dataPlain(value.toString('utf8'),this.dataKey!)}}catch{fail(messages.data)}
 }
}

export { minutes, password, seal, unseal, derive, validateLegacy, type Sealed }
