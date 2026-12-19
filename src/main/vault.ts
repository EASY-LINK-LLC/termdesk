import { credentialEndpoint as endpoint } from './hostEndpoint'
import type { InitializedLogin } from '../shared/linuxAccount'
import type { WorkspaceDatabase } from './workspaceDatabase'
import { validateLegacy } from './security'
import { randomUUID, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import ssh2 from 'ssh2'
const { utils } = ssh2
import { createEmptyWorkspace, isSshHost, parseWorkspace, type Host } from '../shared/model'
import { rootPasswordDocument, parseRootPasswords, sameServer } from './hostRootPasswords'
import { type StoredResidentCredential, validateLoginGroup, listFidoCredentials, remoteCredential, withoutLocalFidoCredential, fidoDocument } from './fidoCredentials'
import { fidoDisplayName, remoteLoginLabels, type RemoteLogin, type ResidentCredential } from '../shared/fido'
import { accountLoginKeys, matchesAccountKey, validFidoAlternates, isFidoReference, isFidoKey, type CredentialMeta } from '../shared/vault'
export interface Protector { available():Promise<boolean>; encrypt(value:string):Promise<Buffer>; decrypt(value:Buffer):Promise<{result:string;shouldReEncrypt?:boolean}> }
interface Entry { revision?:number; id:string;name:string;username?:string;kind:'password'|'key';password?:string;privateKey?:string;passphrase?:string;publicKey?:string;fingerprint?:string;algorithm?:string;created:number }
type ResolvedCredential =
 | {hardware:StoredResidentCredential;backups:StoredResidentCredential[];password?:never;privateKey?:never;passphrase?:never}
 | {hardware?:never;backups?:never;password?:string;privateKey?:string;passphrase?:string}
interface EntryInput { name:string;username?:string;kind:'password'|'key';password?:string;privateKey?:string;passphrase?:string }
interface EntryUpdate { expectedRevision?:number; name:string;username:string;password?:string;privateKey?:string;passphrase?:string }
interface Binding { alternates?:string[];hostId:string;endpoint:string;credential:string;name:string;address:string }
interface Data { version:1; entries:Entry[]; bindings:Binding[] }
const title=(name:unknown)=>{if(typeof name!=='string'||name.length>120)throw new Error('凭据名称不能超过 120 字');return name.trim()}
const account=(value:unknown)=>{if(typeof value!=='string'||!value.trim()||value.length>256)throw new Error('请输入 1–256 字的账号');return value.trim()}
const text=(v:unknown,max:number)=>typeof v==='string'&&v.length<=max
export class Vault {
 private queue:Promise<unknown>=Promise.resolve()
 constructor(private file:string,private protector:Protector,private database?:WorkspaceDatabase){}
 available(){return this.database?Promise.resolve(!this.database.status().locked):this.protector.available()}
 whenIdle(){return this.queue}
 private async requireEncryption(){if(!await this.available())throw new Error('本地安全存储不可用，不能读取或保存凭据')}
 private serial<T>(fn:()=>Promise<T>):Promise<T>{const task=this.queue.then(fn);this.queue=task.catch(()=>{});return task}
 private async read():Promise<Data>{await this.requireEncryption()
 if(this.database){
  const content=this.database.read('credentials-v1.json')
  if(content===undefined)return {version:1,entries:[],bindings:[]}
  validateLegacy(content,'credentials-v1.json');return JSON.parse(content) as Data
 }
 let contents:string;try{const info=await stat(this.file);if(info.size>32000000)throw Error();contents=await readFile(this.file,'utf8')}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return{version:1,entries:[],bindings:[]};throw new Error('凭据库读取失败，原文件已保留')}
 try{const envelope=JSON.parse(contents);if(envelope.version!==1||typeof envelope.encrypted!=='string'||!/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.encrypted))throw Error();const decrypted=await this.protector.decrypt(Buffer.from(envelope.encrypted,'base64'));const data=JSON.parse(decrypted.result) as Data
  if(data.version!==1||!Array.isArray(data.entries)||!Array.isArray(data.bindings)||data.entries.length>256||data.bindings.length>5000)throw Error()
  const ids=new Set<string>()
  for(const e of data.entries){if(!e||!text(e.id,64)||ids.has(e.id)||!text(e.name,120)||!['key','password'].includes(e.kind)||!Number.isFinite(e.created))throw Error();if(e.username!==undefined)account(e.username);ids.add(e.id);if(e.kind==='password'&&!text(e.password,8192))throw Error();if(e.kind==='key'&&(!text(e.privateKey,1048576)||!text(e.publicKey,16384)||!text(e.fingerprint,128)||!text(e.algorithm,128)))throw Error();if(e.passphrase!==undefined&&!text(e.passphrase,8192))throw Error()}
  const bound=new Set<string>();for(const b of data.bindings){if(!b||!text(b.hostId,256)||!text(b.endpoint,64)||!ids.has(b.credential)||bound.has(b.hostId)||!text(b.name,256)||!text(b.address,256))throw Error();bound.add(b.hostId)}
  if(decrypted.shouldReEncrypt)await this.write(data)
  return data
 }catch{throw new Error('凭据库无法解密或格式损坏，原文件已保留')}
 }
 private async write(data:Data){await this.requireEncryption();if(data.entries.length>256||data.bindings.length>5000)throw new Error('凭据数量超过限制');const plain=JSON.stringify(data);if(Buffer.byteLength(plain)>16000000)throw new Error('凭据库超过容量限制');if(this.database){this.database.write('credentials-v1.json',plain);return}let encrypted:Buffer;try{encrypted=await this.protector.encrypt(plain)}catch{throw new Error('本地加密失败，未保存凭据')};await mkdir(dirname(this.file),{recursive:true});try{await writeFile(this.file+'.tmp',JSON.stringify({version:1,encrypted:encrypted.toString('base64')}),{mode:0o600});await rename(this.file+'.tmp',this.file)}catch{throw new Error('加密凭据保存失败，请检查本地目录权限')}}
 private meta(entry:Entry,data:Data):CredentialMeta{return{revision:entry.revision??0,id:entry.id,name:entry.name,username:entry.username,kind:entry.kind,fingerprint:entry.fingerprint,algorithm:entry.algorithm,hasPassphrase:Boolean(entry.passphrase),created:entry.created,hosts:data.bindings.filter(b=>b.credential===entry.id||b.alternates?.includes(entry.id)).map(b=>({...(b.credential!==entry.id?{primary:false}:{}),id:b.hostId,name:b.name,address:b.address}))}}
 private make(input:EntryInput,legacyUsername=false):Entry{
  const e:Entry={id:randomUUID(),name:title(input.name),username:legacyUsername&&input.username===undefined?undefined:account(input.username),kind:input.kind,created:Date.now()}
  if(input.kind==='password'){if(!text(input.password,8192)||!input.password)throw new Error('请输入有效密码');e.password=input.password}
  else if(input.kind==='key'){if(!text(input.privateKey,1048576)||!input.privateKey||input.passphrase!==undefined&&!text(input.passphrase,8192))throw new Error('私钥或口令无效');const key=utils.parseKey(input.privateKey!,input.passphrase);if(key instanceof Error||Array.isArray(key)||!key.getPrivatePEM())throw new Error('私钥解析失败，请检查私钥格式及口令');e.privateKey=input.privateKey;e.passphrase=input.passphrase||undefined;e.publicKey=key.type+' '+key.getPublicSSH().toString('base64');e.fingerprint='SHA256:'+createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/,'');e.algorithm=key.type}
  else throw new Error('凭据类型无效')
  return e
 }
 private hardwareEntries(){
  return this.database ? listFidoCredentials(this.database).filter(entry=>entry.application.startsWith('ssh:')&&entry.publicKey?.startsWith('sk-')) : []
 }
 private hardwareMeta(entry:ResidentCredential,data:Data):CredentialMeta{
  const name=entry.remote && entry.credentialIdHash ? (entry.name||entry.username)+' · '+remoteLoginLabels[entry.remote] : fidoDisplayName(entry)
  return {...this.meta({id:'fido:'+entry.id,name,username:entry.username||undefined,kind:'key',fingerprint:entry.publicKey ? 'SHA256:'+createHash('sha256').update(Buffer.from(entry.publicKey.split(' ')[1],'base64')).digest('base64').replace(/=+$/,'') : undefined,algorithm:entry.publicKey?.split(' ')[0],created:0},data),remote:entry.remote}
 }
 private hardware(host:Host,id:string,alternates:string[]=[]){
  if(!isSshHost(host)||host.auth!=='key')throw new Error('YubiKey 只能用于 SSH 密钥认证')
  const entries=new Map(this.hardwareEntries().map(entry=>['fido:'+entry.id,entry]))
  const lookup=(ref:string)=>{
   const entry=entries.get(ref)
   if(!entry)throw new Error('所选 YubiKey SSH 凭据不存在，请重新读取钥匙')
   return entry
  }
  const hardware=lookup(id),backups=alternates.map(lookup)
  validateLoginGroup([hardware,...backups],host.username)
  return {hardware,backups}
 }
 // RDP gateway grants refer to key identities independently of the Windows account.
 rdpGatewayKeys(ids:string[],forLogin=false){return this.serial(async()=>{
  const data=await this.read(), hardware=this.hardwareEntries()
  return ids.map(id=>{
   const device=hardware.find(e=>'fido:'+e.id===id)
   if(device?.remote)throw new Error('远程登录公钥仅支持 SSH 和 SFTP')
   if(device?.publicKey)return {publicKey:device.publicKey,hardware:forLogin?device:undefined}
   const entry=data.entries.find(e=>e.id===id&&e.kind==='key')
   if(!entry?.privateKey||!entry.publicKey)throw new Error('所选登录密钥已不存在')
   return {publicKey:entry.publicKey,privateKey:forLogin?entry.privateKey:undefined,passphrase:forLogin?entry.passphrase:undefined}
  })
 })}
 accountPublicKeys(username:string, ids:string[]) {return this.serial(async()=>{
  const data=await this.read()
  const hardware=ids.some(isFidoReference) ? this.hardwareEntries() : []
  return ids.map(id=>{
   if(isFidoReference(id)){
    const entry=hardware.find(key=>'fido:'+key.id===id)
    if(entry?.publicKey && matchesAccountKey({kind:'key',username:entry.username},username))return entry.publicKey
   }else{
    const entry=data.entries.find(key=>key.id===id)
    if(entry?.publicKey && matchesAccountKey(entry,username))return entry.publicKey
   }
   throw new Error('所选 SSH 密钥不存在或用户名与目标账户不一致，请重新选择')
  })
 })}
 list(includeFido=false){return this.serial(async()=>{
  const data=await this.read(),local=data.entries.map(e=>this.meta(e,data))
  return includeFido ? local.concat(this.hardwareEntries().map(e=>this.hardwareMeta(e,data))) : local
 })}
 setLoginRoute(id:string,route:RemoteLogin,requireCurrent:()=>void){return this.serial(async()=>{
  if(!this.database)throw new Error('加密数据库不可用')
  if(route!=='mac'&&route!=='smartcard')throw new Error('登录方式无效')
  const data=await this.read()
  requireCurrent()
  const entries=listFidoCredentials(this.database)
  const entry=entries.find(item=>item.id===id)
  if(!entry?.remote||!entry.publicKey)throw new Error('远程登录凭据已更改，请刷新后重试')
  if(entry.remote===route)return id
  const identity=entry.credentialIdHash?{name:entry.name,username:entry.username,credentialIdHash:entry.credentialIdHash}:undefined
  const next=remoteCredential(entry.publicKey,entry.username,route,identity)
  const target=entries.find(item=>item.id===next.id)
  if(target&&(!target.remote||target.publicKey!==entry.publicKey||target.username!==entry.username||
    (target.credentialIdHash&&entry.credentialIdHash&&target.credentialIdHash!==entry.credentialIdHash)))
   throw new Error('登录凭据冲突，原登录方式已保留')
  // The route is part of the persisted ID. Move host references in the same
  // encrypted snapshot, reusing a matching record created by earlier versions.
  const updated=entries.filter(item=>item.id!==id && item.id!==next.id)
  updated.push(target?.credentialIdHash?target:next)
  const rebind=(ref:string)=>ref==='fido:'+id?'fido:'+next.id:ref
  for(const binding of data.bindings){
   binding.credential=rebind(binding.credential)
   if(binding.alternates)binding.alternates=binding.alternates.map(rebind)
  }
  this.database.writeDocuments([[fidoDocument,JSON.stringify({version:1,entries:updated})],['credentials-v1.json',JSON.stringify(data)]])
  return next.id
 })}
 removeHardware(entry:ResidentCredential){return this.serial(async()=>{
  if(!this.database)throw new Error('加密数据库不可用')
  const data=await this.read(), removed='fido:'+entry.id
  const bindings=data.bindings.flatMap(binding=>{
   const remaining=[binding.credential,...binding.alternates??[]].filter(id=>id!==removed)
   return remaining.length ? [{...binding,credential:remaining[0],alternates:remaining.length>1?remaining.slice(1):undefined}] : []
  })
  const updated=withoutLocalFidoCredential(this.database,entry)
  if(updated===undefined)return false
  this.database.writeDocuments([[fidoDocument,updated],['credentials-v1.json',JSON.stringify({...data,bindings})]])
  return true
 })}
 private sameCredential(a:Entry,b:Entry){return a.username===b.username&&a.kind===b.kind&&(a.kind==='password'?a.password===b.password:a.privateKey?.trim()===b.privateKey?.trim()&&(a.passphrase||'')===(b.passphrase||''))}
 private requireUniqueName(data:Data,name:string,id?:string){if(name&&data.entries.some(entry=>entry.id!==id&&entry.name===name))throw new Error('该凭据名称已存在，请使用或编辑已有凭据')}
 private insert(input:EntryInput,legacyUsername=false){return this.serial(async()=>{const data=await this.read();const e=this.make(input,legacyUsername);const match=data.entries.find(value=>this.sameCredential(value,e));if(match){if(e.name&&data.entries.some(value=>value.name===e.name&&value.id!==match.id))this.requireUniqueName(data,e.name);return this.meta(match,data)}this.requireUniqueName(data,e.name);data.entries.push(e);await this.write(data);return this.meta(e,data)})}
 save(input:EntryInput&{username:string}){return this.insert(input)}
 update(id:string,input:EntryUpdate){return this.serial(async()=>{
  const data=await this.read(),existing=data.entries.find(entry=>entry.id===id)
  if(!existing)throw new Error('凭据已不存在，请刷新后重试')
  if(input.expectedRevision!==undefined&&input.expectedRevision!==(existing.revision??0))throw new Error('凭据已更改，请重新打开后编辑')
  const name=title(input.name),username=account(input.username)
  this.requireUniqueName(data,name,id)
  if(input.password!==undefined&&!text(input.password,8192))throw new Error('密码无效')
  if(input.passphrase!==undefined&&!text(input.passphrase,8192))throw new Error('私钥口令无效')
  let next:Entry
  if(existing.kind==='password'){
   if(input.privateKey!==undefined||input.passphrase)throw new Error('密码凭据不能替换私钥或私钥口令')
   next={...existing,name,username,password:input.password||existing.password}
  }else{
   if(input.password)throw new Error('私钥凭据不能设置登录密码')
   next={...this.make({name,username,kind:'key',privateKey:input.privateKey??existing.privateKey,passphrase:input.passphrase||existing.passphrase}),id:existing.id,created:existing.created}
  }
  next.revision=(existing.revision??0)+1
  data.entries[data.entries.indexOf(existing)]=next
  if(existing.username!==username)data.bindings=data.bindings.filter(binding=>binding.credential!==id)
  await this.write(data);return this.meta(next,data)
 })}
 remember(host:Host,input:{password?:string;privateKey?:string;passphrase?:string}){return this.serial(async()=>{const data=await this.read();const binding=data.bindings.find(b=>b.hostId===host.id&&b.endpoint===endpoint(host));const existing=binding&&data.entries.find(e=>e.id===binding.credential);const fresh=this.make({name:'',username:host.username,kind:host.auth==='key'?'key':'password',...input});
  const match=data.entries.find(value=>this.sameCredential(value,fresh));
  if(match){data.bindings=data.bindings.filter(b=>b.hostId!==host.id);data.bindings.push({hostId:host.id,endpoint:endpoint(host),credential:match.id,name:host.name,address:host.address});await this.write(data);return this.meta(match,data)}
  // Shared credentials are never overwritten as a side effect of saving one host.
  if(existing&&data.bindings.filter(b=>b.credential===existing.id).length===1){fresh.revision=(existing.revision??0)+1;fresh.id=existing.id;fresh.created=existing.created;fresh.name=existing.name;data.entries[data.entries.indexOf(existing)]=fresh}else data.entries.push(fresh)
  data.bindings=data.bindings.filter(b=>b.hostId!==host.id);data.bindings.push({hostId:host.id,endpoint:endpoint(host),credential:fresh.id,name:host.name,address:host.address});await this.write(data);return this.meta(fresh,data)
 })}
 // A verified SSH listener move retains the original login and its recovery record.
 saveSshPort(sessionHost:Host, port:number) {
  return this.serial(async()=>{
   if (sessionHost.id.startsWith('quick-')) return
   const db=this.database
   if (!db || !isSshHost(sessionHost) || !Number.isInteger(port) || port<20000 || port>59999) throw new Error('无法保存 SSH 端口')
   const data=await this.read()
   const workspace=parseWorkspace(JSON.parse(db.read('workspace-v1.json') ?? JSON.stringify(createEmptyWorkspace())))
   const host=workspace.hosts.find(item=>item.id===sessionHost.id)
   if (!host || !sameServer(sessionHost,host)) throw new Error('主机已删除或连接地址已更改')
   const binding=data.bindings.find(item=>item.hostId===host.id && item.endpoint===endpoint(host))
   const records=parseRootPasswords(db.read(rootPasswordDocument))
   const recovery=records.find(item=>item.hostId===host.id && sameServer(item,host))
   host.port=port
   const changes: Parameters<typeof db.writeDocuments>[0][number][]=[['workspace-v1.json',JSON.stringify(workspace)]]
   if (binding) {
    binding.endpoint=endpoint(host)
    changes.push(['credentials-v1.json',JSON.stringify(data)])
   }
   if (recovery) {
    recovery.port=port
    changes.push([rootPasswordDocument,JSON.stringify(records)])
   }
   db.writeDocuments(changes)
   return workspace
  })
 }
 // Commit the rotation record and the login binding in the same database write.
 saveRotatedRoot(sessionHost:Host, password:string|undefined, login?:InitializedLogin) {
  return this.serial(async () => {
   const db = this.database
   if (!db || (!password && !login) || !isSshHost(sessionHost)) throw new Error('无法保存主机 root 密码')
   const data = login ? await this.read() : undefined
   const workspace = parseWorkspace(JSON.parse(db.read('workspace-v1.json') ?? JSON.stringify(createEmptyWorkspace())))
   const temporary = sessionHost.id.startsWith('quick-')
   const id = temporary ? sessionHost.id.slice(6) : sessionHost.id
   let host = workspace.hosts.find(item => item.id === id)
   const adding = !host && temporary
   if (adding) {
    host = {...sessionHost, id, group:''}
    workspace.hosts.push(host)
   }
   if (!host || !sameServer(sessionHost, host)) throw new Error('主机已删除或连接地址已更改')
   const records = parseRootPasswords(db.read(rootPasswordDocument))
   const old = records.find(item=>item.hostId===id && sameServer(item,host))
   const recovery = password ?? old?.password
   const changes: Parameters<typeof db.writeDocuments>[0][number][] = []
   if(recovery){
    const updated=records.filter(item=>item.hostId!==id)
    updated.push({hostId:id,address:host.address,port:login?.port??host.port,password:recovery})
    changes.push([rootPasswordDocument,JSON.stringify(updated)])
   }
   if (login && data) {
    host.port = login.port
    host.username = account(login.username)
    host.auth = 'key'
    const [credential,...alternates]=accountLoginKeys(login.credentialIds)
    if(isFidoReference(credential)) {
     if(!validFidoAlternates(credential,alternates))throw new Error('登录钥匙无效')
     this.hardware(host,credential,alternates)
    } else {
     const entry=data.entries.find(key=>key.id===credential)
     if(!entry || !matchesAccountKey(entry,host.username))throw new Error('登录密钥与账户不匹配')
    }
    data.bindings = data.bindings.filter(item => item.hostId !== id)
    data.bindings.push({hostId:id,endpoint:endpoint(host),credential,alternates:alternates.length?alternates:undefined,name:host.name,address:host.address})
    changes.push(['credentials-v1.json', JSON.stringify(data)])
   }
   if (adding || login) changes.push(['workspace-v1.json', JSON.stringify(workspace)])
   db.writeDocuments(changes)
   return adding || login ? workspace : undefined
  })
 }
 async exportCredential(id:string, revision:number, password:string) {
  if (!this.database) throw new Error('请先解锁工作区')
  return this.database.readCredentialForExport(password, content => {
   const entry = content && (JSON.parse(content) as Data).entries.find(item=>item.id===id)
   if (!entry || (entry.revision??0)!==revision) throw new Error('凭据已更改，请重新选择')
   if (isFidoKey(entry)) throw new Error('YubiKey 私钥保存在硬件内')
   const secret = entry.kind==='password' ? entry.password : entry.privateKey
   if (!secret) throw new Error('该凭据没有可导出的内容')
   return secret
  })
 }
 async rootPasswordForExport(host:Host) {
  const db = this.database
  if (!db || !isSshHost(host)) throw new Error('请选择已保存的 SSH 主机')
  const belongs = (record: {hostId:string;address:string;port:number}) => record.hostId === host.id && sameServer(record,host)
  return db.readForRootExport(read => {
   const record = parseRootPasswords(read(rootPasswordDocument)).find(belongs)
   if (record) return record.password
   if (host.username === 'root' && host.auth === 'password') {
    const content = read('credentials-v1.json')
    if (content) {
     const data:Data = JSON.parse(content)
     const binding = data.bindings.find(item => item.hostId === host.id && item.endpoint === endpoint(host))
     const entry = data.entries.find(item => item.id === binding?.credential && item.kind === 'password')
     if (entry?.password) return entry.password
    }
   }
   throw new Error('该主机没有保存的 root 密码')
  })
 }
 // Match the saved endpoint just as forHost does, without exposing credential metadata to the library.
 yubiKeyHostIds(hosts:Host[]){return this.serial(async()=>{
  const {bindings,entries}=await this.read()
  const hardware=new Set(entries.filter(isFidoKey).map(entry=>entry.id))
  const endpoints=new Map(bindings.filter(b=>isFidoReference(b.credential)||hardware.has(b.credential))
    .map(b=>[b.hostId,b.endpoint]))
  return hosts.filter(host=>isSshHost(host)&&host.auth==='key'&&endpoints.has(host.id)&&endpoints.get(host.id)===endpoint(host))
    .map(host=>host.id)
 })}
 forHost(host:Host){return this.serial(async()=>{
  if(host.protocol==='serial')return null
  const data=await this.read()
  const binding=data.bindings.find(item=>item.hostId===host.id&&item.endpoint===endpoint(host))
  if(!binding)return null
  if(isFidoReference(binding.credential)){
   const meta=this.hardwareMeta(this.hardware(host,binding.credential).hardware,data)
   return {...meta,username:host.username,alternates:binding.alternates??[]}
  }
  const entry=data.entries.find(item=>item.id===binding.credential)
  if(!entry||entry.kind!==host.auth)return null
  return {...this.meta(entry,data),...(entry.username!==undefined?{username:host.username}:{})}
 })}
 resolve(host:Host):Promise<ResolvedCredential>{return this.serial(async()=>{
  const data=await this.read()
  const binding=data.bindings.find(item=>item.hostId===host.id&&item.endpoint===endpoint(host))
  if(binding&&isFidoReference(binding.credential))return this.hardware(host,binding.credential,binding.alternates)
  const entry=binding&&data.entries.find(item=>item.id===binding.credential)
  if(!entry||entry.kind!==host.auth)throw new Error('该主机没有可用的已保存凭据，请重新关联或输入')
  return {password:entry.password,privateKey:entry.privateKey,passphrase:entry.passphrase}
 })}
 resolveCredential(host:Host,id:string):Promise<ResolvedCredential>{return this.serial(async()=>{
  const data=await this.read()
  if(isFidoReference(id)){
   const binding=data.bindings.find(b=>b.hostId===host.id&&b.endpoint===endpoint(host)&&b.credential===id)
   return this.hardware(host,id,binding?.alternates)
  }
  const entry=data.entries.find(value=>value.id===id)
  if(!entry)throw new Error('所选凭据已不存在，请重新选择')
  if(entry.kind!==(host.auth==='key'?'key':'password'))throw new Error('凭据类型与主机认证方式不匹配')
  const bound=data.bindings.some(binding=>binding.hostId===host.id&&binding.endpoint===endpoint(host)&&binding.credential===id)
  if(entry.username===undefined){if(!bound)throw new Error('请先在密钥管理补充凭据账号')}
  else if(entry.username!==host.username&&!bound)throw new Error('凭据账号与主机登录账号不匹配')
  // Selecting an identity for one connection must not create or change a saved binding.
  return{password:entry.password,privateKey:entry.privateKey,passphrase:entry.passphrase}
 })}
 bind(host:Host,id:string|null,expectedId?:string|string[]|null,alternates?:string[]){return this.serial(async()=>{
  const data=await this.read()
  if(host.protocol==='serial' && id!==null)throw new Error('串口主机无需登录凭据')
  const current=data.bindings.find(binding=>binding.hostId===host.id)
  const currentId=current?.credential??null
  const stale=Array.isArray(expectedId)
   ? JSON.stringify(expectedId)!==JSON.stringify(current?[current.credential,...(current.alternates??[])]:[])
   : expectedId!==undefined&&expectedId!==currentId&&currentId!==id
  if(stale)throw new Error('主机的凭据关联已更改，请刷新后重新选择')
  if(alternates!==undefined&&!validFidoAlternates(id,alternates))throw new Error('主机登录钥匙无效')
  if(isFidoReference(id)){
   if(alternates===undefined&&currentId===id)alternates=current?.alternates
   this.hardware(host,id,alternates)
  }
  else if(id!==null){
   const entry=data.entries.find(value=>value.id===id)
   if(!entry||entry.kind!==host.auth)throw new Error('凭据类型与主机认证方式不匹配')
   // Backfill only on an explicit save, in the same atomic write as its host binding.
   if(entry.username===undefined){entry.username=account(host.username);entry.revision=(entry.revision??0)+1}
   else if(entry.username!==host.username&&!data.bindings.some(binding=>binding.hostId===host.id&&binding.endpoint===endpoint(host)&&binding.credential===id))throw new Error('凭据账号与主机登录账号不匹配')
  }
  data.bindings=data.bindings.filter(binding=>binding.hostId!==host.id)
  if(id)data.bindings.push({alternates,hostId:host.id,endpoint:endpoint(host),credential:id,name:host.name,address:host.address})
  await this.write(data)
 })}
 unbind(hostId:string,expectedId?:string){return this.serial(async()=>{const data=await this.read();if(expectedId!==undefined&&data.bindings.find(b=>b.hostId===hostId)?.credential!==expectedId)throw new Error('凭据关联已更改，请重新确认');data.bindings=data.bindings.filter(b=>b.hostId!==hostId);await this.write(data)})}
 rename(id:string,name:string){return this.serial(async()=>{const data=await this.read(),e=data.entries.find(e=>e.id===id);if(!e)throw new Error('凭据不存在');const nextName=title(name);this.requireUniqueName(data,nextName,id);e.name=nextName;e.revision=(e.revision??0)+1;await this.write(data)})}
 remove(id:string,expectedRevision?:number){return this.serial(async()=>{const data=await this.read();if(expectedRevision!==undefined&&(data.entries.find(e=>e.id===id)?.revision??0)!==expectedRevision)throw new Error('凭据已更改，请重新确认删除');data.entries=data.entries.filter(e=>e.id!==id);data.bindings=data.bindings.filter(b=>b.credential!==id);await this.write(data)})}
 publicKey(id:string){return this.serial(async()=>{const data=await this.read(),e=data.entries.find(e=>e.id===id);if(!e?.publicKey)throw new Error('该凭据没有公钥');return e.publicKey})}
 async generate(name:string,passphrase:string,username?:string){title(name);if(username!==undefined)account(username);if(!text(passphrase,8192))throw new Error('口令无效');await this.requireEncryption();const pair=await new Promise<{private:string;public:string}>((yes,no)=>utils.generateKeyPair('ed25519',passphrase?{passphrase,cipher:'aes256-cbc',rounds:16}:{},(e,p)=>e?no(new Error('密钥生成失败')):yes(p)));return this.insert({kind:'key',name,username,privateKey:pair.private,passphrase},username===undefined)}
}
