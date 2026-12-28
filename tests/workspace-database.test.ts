import { ApiVariables, apiVariablesDocument } from '../src/main/apiVariables'
import { SourceProfiles } from '../src/main/dataSources/profiles'
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { mkdtempSync,readFileSync,truncateSync,rmSync,writeFileSync,mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createECDH, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { SecureNative,type HardwareKey,type Pair } from '../src/main/secureNative'
import { WorkspaceDatabase } from '../src/main/workspaceDatabase'
import { SecurityManager } from '../src/main/security'
import { Vault } from '../src/main/vault'
import { accountLoginHardware, fidoDocument, listFidoCredentials, rememberFidoCredentials, rememberRemoteKeys, remoteCredential } from '../src/main/fidoCredentials'
import { Snippets } from '../src/main/snippets'
import { createDemo } from './fixtures/workspace'

const pass='test-only-passphrase',next='different-test-passphrase'
const nativeFile=join(process.cwd(),'native/resources',process.platform+'-'+process.arch,process.platform==='win32'?'termdesk-security.exe':'termdesk-security')
function device(serial:number):HardwareKey{
 const ecdh=createECDH('prime256v1')
 return {serial,public:ecdh.generateKeys().toString('base64')}
}
const pair:Pair=[device(1),device(2)],otherPair:Pair=[device(3),device(4)]
// Only hardware I/O is substituted. SQLCipher, authenticated storage, services,
// password wrapping and all snapshot import/export operations use production code.
class TestNative extends SecureNative{
 inserted:HardwareKey=pair[0]
 async hardware(action:'pair'|'seal'|'open',signal:AbortSignal,keys?:Pair,data?:Buffer,aad?:Buffer){
  if(signal.aborted)throw Error('cancelled')
  if(action==='pair')return this.inserted
  const prefix=Buffer.from(keys!.length===1?'v4:':keys!.length===2?'v3:':'v5:'+String.fromCharCode(keys!.length))
  if(action==='seal')return Buffer.concat([prefix,data!,aad!]).toString('base64')
  if(!keys!.some(k=>k.public===this.inserted.public&&k.serial===this.inserted.serial)||!data!.subarray(prefix.length+32).equals(aad!))throw Error('钥匙不匹配')
  return data!.subarray(prefix.length,prefix.length+32).toString('base64')
 }
}
let dir:string,native:TestNative
function workspace(directory=dir){
 mkdirSync(directory,{recursive:true})
 const legacy=new SecurityManager(join(directory,'security-v1.json'),['credentials-v1.json','snippets-v1.json'].map(n=>join(directory,n)))
 const db=new WorkspaceDatabase(directory,native,()=>{})
 return {db,legacy,vault:new Vault(join(directory,'credentials-v1.json'),legacy.protector,db),snippets:new Snippets(join(directory,'snippets-v1.json'),legacy.protector,db)}
}
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'td-db-test-'));native=new TestNative(nativeFile)})
afterEach(()=>rmSync(dir,{force:true,recursive:true}))
describe('SQLCipher portable workspace',()=>{
 it('keeps API variables encrypted across locks and excludes them from exported backups',async()=>{
  const db=workspace().db
  await db.initialize();await db.setup(pass,5)
  const variables=new ApiVariables(db)
  variables.update('https://example.test',[{key:'token',value:'local-only-test-value'}])
  expect(readFileSync(db.file).includes('local-only-test-value')).toBe(false)
  db.lock()
  expect(()=>variables.list()).toThrow()
  await db.unlock(pass)
  const file=join(dir,'api-backup.db')
  await db.exportFile(file)
  expect(variables.list()).toHaveLength(1)
  const target=workspace(join(dir,'second')).db
  await target.initialize()
  const backup=target.inspectBackup(file)
  expect(backup.documents[apiVariablesDocument]).toBeUndefined()
  await target.importBackup(backup,pass)
  expect(new ApiVariables(target).list()).toEqual([])
  await target.importBackup(target.inspectBackup(db.file),pass)
  expect(new ApiVariables(target).list()).toEqual([])
 })
 it('protects database profiles across lock, password rotation and repeated backup merge',async()=>{
  const source=workspace().db
  await source.initialize();await source.setup(pass,5)
  const profiles=new SourceProfiles(source)
  const saved=profiles.save({engine:'mysql',host:'db.example.test',port:3306,user:'demo',database:'shop',tls:true,name:'shop',password:'fixture-only-secret'})
  expect(saved).not.toHaveProperty('password')
  expect(readFileSync(source.file).includes('fixture-only-secret')).toBe(false)
  expect(()=>profiles.resolve({...saved,host:'other.example.test'})).toThrow('重新输入密码')
  source.lock()
  expect(()=>profiles.list()).toThrow()
  await source.unlock(pass)
  await source.changePassword(pass,next)
  const target=workspace(join(dir,'second')).db
  await target.initialize();await target.setup(pass,5)
  const backup=target.inspectBackup(source.file)
  await target.importBackup(backup,next)
  const restored=new SourceProfiles(target)
  expect(restored.get(saved.id,saved.revision).password).toBe('fixture-only-secret')
  const edited=restored.save({...saved,name:'renamed'})
  await target.importBackup(backup,next)
  expect(restored.list()).toEqual([edited])
  expect(()=>restored.remove(saved.id,saved.revision)).toThrow()
  restored.remove(edited.id,edited.revision)
  expect(restored.list()).toEqual([])
 })
 it('rejects stale saves after another desktop replaces the same workspace',async()=>{
  const a=workspace().db,b=workspace().db
  await a.initialize();await a.setup(pass,5)
  await b.initialize();await b.unlock(pass)
  await b.setLockMinutes(10)
  const disk=readFileSync(a.file)
  await expect(a.setLockMinutes(30)).rejects.toThrow('工作区数据库已变更')
  expect(a.status().lockMinutes).toBe(5)
  expect(readFileSync(a.file)).toEqual(disk)
  await b.setLockMinutes(1)
 })
 it('does not overwrite a workspace created after first launch or a live journal',async()=>{
  const a=workspace().db,b=workspace().db
  await a.initialize();await b.initialize()
  await b.setup(pass,5)
  const disk=readFileSync(b.file)
  await expect(a.setup(next,5)).rejects.toThrow()
  writeFileSync(b.file+'-wal','')
  await expect(b.setLockMinutes(10)).rejects.toThrow('正在使用')
  expect(readFileSync(b.file)).toEqual(disk)
 })
 it('restores the shared Supervisor template after restart and keeps it on backup merge',async()=>{
  const {supervisorTemplate}=await import('../src/shared/supervisorConfig')
  const {db}=workspace(),source=workspace(join(dir,'incoming')).db
  await db.initialize();await db.setup(pass,10)
  await source.initialize();await source.setup(next,5)
  source.write('workspace-v1.json',JSON.stringify({...createDemo(),supervisorTemplate}))
  const backup=source.inspectBackup(source.file)
  await db.importBackup(backup,next)
  db.lock()
  const restarted=workspace().db
  await restarted.initialize();await restarted.unlock(pass)
  const saved=JSON.parse(restarted.read('workspace-v1.json')!)
  expect(saved.supervisorTemplate).toBe(supervisorTemplate)
  const edited=supervisorTemplate+'; local edit\n'
  restarted.write('workspace-v1.json',JSON.stringify({...saved,supervisorTemplate:edited}))
  await restarted.importBackup(backup,next)
  expect(JSON.parse(restarted.read('workspace-v1.json')!).supervisorTemplate).toBe(edited)
 })
 it('persists never-lock and starts a fresh deadline when automatic locking is re-enabled',async()=>{
  const {db}=workspace()
  await db.initialize()
  await db.setup(pass,5)
  expect(db.autoLockDisabled).toBe(false)
  await db.setLockMinutes(0)
  expect(db.autoLockDisabled).toBe(true)
  expect(db.lock().locked).toBe(true)
  const restarted=workspace().db
  await restarted.initialize()
  expect(restarted.status()).toMatchObject({locked:true,lockMinutes:0})
  expect(restarted.autoLockDisabled).toBe(false)
  await restarted.unlock(pass)
  expect(restarted.autoLockDisabled).toBe(true)
  const now=Date.now()+86_400_000
  const clock=vi.spyOn(Date,'now').mockReturnValue(now)
  try{
   restarted.checkIdle()
   restarted.assertUnlocked()
   await expect(restarted.setLockMinutes(1)).resolves.toMatchObject({locked:false,lockMinutes:1})
   expect(restarted.autoLockDisabled).toBe(false)
   clock.mockReturnValue(now+59_999)
   restarted.assertUnlocked()
   clock.mockReturnValue(now+60_000)
   restarted.checkIdle()
   expect(restarted.status().locked).toBe(true)
  }finally{clock.mockRestore()}
 })
 it('preserves the destination when the temporary database exceeds its read limit',()=>{
  const file=join(dir,'existing.db')
  writeFileSync(file,'untouched')
  const io=native as unknown as {database:(mode:string,path:string)=>string}
  const create=vi.spyOn(io,'database').mockImplementationOnce((mode,path)=>{
   expect(mode).toBe('create')
   truncateSync(path,144*1024*1024+1)
   return ''
  })
  expect(()=>native.write(file,'{}')).toThrow('144 MiB')
  expect(create).toHaveBeenCalledOnce()
  expect(readFileSync(file,'utf8')).toBe('untouched')
 })
 it('preserves an unreadable database instead of allowing first-time setup',async()=>{
  const {db}=workspace()
  writeFileSync(db.file,'invalid database')
  await db.initialize()
  expect(db.status()).toMatchObject({configured:true,locked:true,error:expect.any(String)})
  await expect(db.setup(pass,5)).rejects.toThrow('无法读取')
  expect(readFileSync(db.file,'utf8')).toBe('invalid database')
 })
 it('authenticates each credential export and preserves the stored private key format',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const item=await vault.save({kind:'password',username:'test',name:'test',password:'fixture-secret'})
  const key=await vault.generate('fixture','fixture-key-pass','test')
  await expect(vault.exportCredential(item.id,0,next)).rejects.toThrow('主密码错误')
  expect(await vault.exportCredential(item.id,0,pass)).toBe('fixture-secret')
  const exported=await vault.exportCredential(key.id,0,pass)
  expect(exported).toBe((await vault.resolveCredential({...createDemo().hosts[0],auth:'key',username:'test'},key.id)).privateKey)
  await vault.update(item.id,{expectedRevision:0,name:'changed',username:'test',password:'replacement'})
  await expect(vault.exportCredential(item.id,0,pass)).rejects.toThrow('凭据已更改')
  await db.changeMode(pass,pair)
  native.inserted=otherPair[0]
  await expect(vault.exportCredential(item.id,1,pass)).rejects.toThrow('钥匙不匹配')
  native.inserted=pair[1]
  expect(await vault.exportCredential(item.id,1,'')).toBe('replacement')
  db.lock()
  await expect(vault.exportCredential(item.id,1,'')).rejects.toThrow('解锁')
 })
 it('stores rotations on the host without changing shared password entries or bindings',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const config=createDemo()
  const [a,b]=config.hosts.slice(0,2).map(host=>({...host,username:'root',auth:'password' as const}))
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[a,b]}))
  const old=await vault.save({name:'shared root',username:'root',kind:'password',password:'fixture-original'})
  await vault.bind(a,old.id);await vault.bind(b,old.id)
  const hardware=vi.spyOn(native,'hardware')
  expect(await vault.rootPasswordForExport(a)).toBe('fixture-original')
  await vault.saveRotatedRoot(a,'fixture-first')
  expect((await vault.forHost(a))?.id).toBe(old.id)
  await vault.saveRotatedRoot(a,'fixture-second')
  expect((await vault.forHost(a))?.id).toBe(old.id)
  expect((await vault.resolve(a)).password).toBe('fixture-original')
  expect((await vault.resolve(b)).password).toBe('fixture-original')
  expect(await vault.rootPasswordForExport(a)).toBe('fixture-second')
  native.inserted=otherPair[0]
  await expect(vault.rootPasswordForExport(a)).rejects.toThrow('不匹配')
  native.inserted=pair[1]
  expect(await vault.rootPasswordForExport(a)).toBe('fixture-second')
  expect(hardware.mock.calls.filter(([action])=>action==='open')).toHaveLength(4)
  expect(native.read(db.file)).not.toContain('fixture-second')
 })
 it('keeps root recovery separate from key login, including after a restart and hardware migration',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const config=createDemo(), host=config.hosts[0]
  db.write('workspace-v1.json',JSON.stringify(config))
  const key=await vault.generate('fixture','','deploy');await vault.bind(host,key.id)
  await vault.saveRotatedRoot({...host,username:'root'},'fixture-recovery')
  expect((await vault.forHost(host))?.id).toBe(key.id)
  await expect(vault.rootPasswordForExport(host)).rejects.toThrow('硬件解锁')
  await db.changeMode(pass,pair)
  db.lock()
  const reopened=workspace();await reopened.db.initialize();await reopened.db.unlock('')
  expect(await reopened.vault.rootPasswordForExport(host)).toBe('fixture-recovery')
  reopened.db.write('workspace-v1.json',JSON.stringify({...config,hosts:[]}))
  reopened.db.write('workspace-v1.json',JSON.stringify(config))
  await expect(reopened.vault.rootPasswordForExport(host)).rejects.toThrow('没有保存')
 })
 it('moves only the SSH port while retaining user, binding and recovery password',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const config=createDemo(), host={...config.hosts[0],username:'demo',auth:'password' as const,port:22}
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[host]}))
  const password=await vault.save({kind:'password',username:'demo',name:'demo',password:'fixture-login'})
  await vault.bind(host,password.id)
  await vault.saveRotatedRoot(host,'fixture-recovery')
  const moved=(await vault.saveSshPort(host,24000))!.hosts[0]
  expect(moved).toMatchObject({...host,port:24000})
  expect(await vault.forHost(host)).toBeNull()
  expect((await vault.resolve(moved)).password).toBe('fixture-login')
  expect(await vault.rootPasswordForExport(moved)).toBe('fixture-recovery')
  await expect(vault.saveSshPort(host,25000)).rejects.toThrow('地址已更改')
  expect(await vault.saveSshPort({...moved,id:'quick-test'},25000)).toBeUndefined()
  expect(JSON.parse(db.read('workspace-v1.json')!).hosts).toEqual([moved])
 })
 it('selects SSH keys by account and binds a software login after initialization',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const config=createDemo(), host={...config.hosts[0],username:'root',auth:'password' as const}
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[host]}))
  const key=await vault.generate('root','', 'operator')
  const password=await vault.save({kind:'password',name:'operator',username:'operator',password:'fixture'})
  await expect(vault.accountPublicKeys('root',[key.id])).rejects.toThrow('用户名')
  await expect(vault.accountPublicKeys('operator',[password.id])).rejects.toThrow()
  expect(await vault.accountPublicKeys('operator',[key.id])).toEqual([await vault.publicKey(key.id)])
  const second=await vault.generate('second','','operator')
  await vault.saveRotatedRoot(host,'fixture-password',{username:'operator',port:24000,credentialIds:[key.id,second.id]})
  const [updated]=JSON.parse(db.read('workspace-v1.json')!).hosts
  expect(await vault.forHost(updated)).toMatchObject({id:key.id,alternates:[]})
  expect((await vault.resolve(updated)).privateKey).toBeTruthy()
 })
 it('moves the root recovery record, SSH endpoint and selected hardware binding together',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const config=createDemo(), host={...config.hosts[0],username:'root',auth:'password' as const}
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[host]}))
  const old=await vault.save({name:'old root',username:'root',kind:'password',password:'old fixture'})
  await vault.bind(host,old.id)
  const key={id:'a'.repeat(64),name:'primary',application:'ssh:lab',username:'hardware-label',publicKey:'sk-ssh-ed25519@openssh.com AAAA'}
  const backup={...key,id:'b'.repeat(64),name:'backup'}
  const refs=[key,backup].map(entry=>'fido:'+entry.id)
  const software=await vault.generate('fallback','','devops')
  const login={port:34567,username:'devops',credentialIds:[software.id,...refs]}
  await expect(vault.saveRotatedRoot(host,'new fixture',login)).rejects.toThrow()
  expect((await vault.resolve(host)).password).toBe('old fixture')
  rememberFidoCredentials(db,[key,backup])
  const originalEntries=JSON.parse(db.read('credentials-v1.json')!).entries
  await vault.saveRotatedRoot(host,'new fixture',login)
  db.lock()
  const restored=workspace();await restored.db.initialize();await restored.db.unlock('')
  expect(JSON.parse(restored.db.read('credentials-v1.json')!).entries).toEqual(originalEntries)
  expect(await restored.vault.exportCredential(old.id,old.revision??0,'')).toBe('old fixture')
  const [updated]=JSON.parse(restored.db.read('workspace-v1.json')!).hosts
  expect(updated).toEqual({...host,port:login.port,username:'devops',auth:'key'})
  expect(await restored.vault.resolve(updated)).toEqual({hardware:key,backups:[backup]})
  expect(await restored.vault.forHost(updated)).toMatchObject({id:refs[0],alternates:[refs[1]],username:'devops'})
  await expect(restored.vault.bind(updated,refs[0],refs,[software.id])).rejects.toThrow('只有 YubiKey')
  await restored.vault.bind(updated,refs[0],refs,[])
  await expect(restored.vault.bind(updated,refs[0],refs,[refs[1]])).rejects.toThrow('已更改')
  await restored.vault.bind(updated,refs[0],[refs[0]],[refs[1]])
  await restored.vault.removeHardware(key)
  expect(await restored.vault.resolve(updated)).toMatchObject({hardware:backup,backups:[]})
  expect(await restored.vault.rootPasswordForExport(updated)).toBe('new fixture')
  expect(await restored.vault.forHost(host)).toBeNull()
 })
 it('creates a durable host for a temporary SSH connection and rejects a changed endpoint',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const host={...createDemo().hosts[0],id:'quick-temporary',auth:'password' as const,username:'root'}
  const created=await vault.saveRotatedRoot(host,'fixture-temporary')
  const saved=created!.hosts[0]
  expect(saved.id).toBe('temporary')
  expect(await vault.list()).toEqual([])
  expect(await vault.forHost(saved)).toBeNull()
  expect(await vault.rootPasswordForExport(saved)).toBe('fixture-temporary')
  await expect(vault.saveRotatedRoot({...host,port:2222},'wrong-endpoint')).rejects.toThrow('地址已更改')
  expect(await vault.rootPasswordForExport(saved)).toBe('fixture-temporary')
 })
 it('restores FIDO2 metadata after restart and backup, merging reads from multiple keys',async()=>{
  const {db,vault}=workspace()
  await db.initialize();await db.setup(pass,5)
  expect(listFidoCredentials(db)).toEqual([])
  const first={id:'a'.repeat(64),application:'ssh:test',name:'first',username:'alice'}
  const second={id:'b'.repeat(64),application:'example.test',name:'second',username:'bob'}
  rememberFidoCredentials(db,[first])
  rememberFidoCredentials(db,[second])
  const renamed={...first,name:'renamed',publicKey:'sk-ssh-ed25519@openssh.com AAAA'}
  rememberFidoCredentials(db,[renamed])
  rememberFidoCredentials(db,[])
  await expect(vault.removeHardware(first)).rejects.toThrow('已更改')
  expect(await vault.removeHardware(renamed)).toBe(true)
  expect(listFidoCredentials(db)).toEqual([second])
  expect(await vault.removeHardware(renamed)).toBe(false)
  rememberFidoCredentials(db,[renamed])
  const expected=[second,renamed]
  expect(listFidoCredentials(db)).toEqual(expected)
  expect(()=>db.write(fidoDocument,JSON.stringify({version:1,entries:[{...first,pin:'fixture'}]}))).toThrow('无效')
  db.lock()
  expect(()=>listFidoCredentials(db)).toThrow('解锁')
  const restarted=workspace().db
  await restarted.initialize();await restarted.unlock(pass)
  expect(listFidoCredentials(restarted)).toEqual(expected)
  await restarted.changePassword(pass,next)
  const backup=join(dir,'fido-backup.db')
  await restarted.exportFile(backup)
  const restored=workspace(join(dir,'restored')).db
  await restored.initialize()
  await restored.importBackup(restored.inspectBackup(backup),next)
  expect(listFidoCredentials(restored)).toEqual(expected)
 })
 it('uses one stable hardware ID across client reads, direct card reads, and unlocks',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const host={...createDemo().hosts[0],protocol:'ssh' as const,auth:'key' as const,username:'devops'}
  const second={...host,id:randomUUID()}
  const algorithm='sk-ssh-ed25519@openssh.com'
  const publicKey=algorithm+' '+Buffer.concat([Buffer.from(algorithm),Buffer.alloc(32,2),Buffer.from('ssh:fixture')].flatMap(data=>{
   const size=Buffer.alloc(4);size.writeUInt32BE(data.length);return [size,data]
  })).toString('base64')
  const input={name:'master',username:host.username,publicKey,application:'ssh:fixture',credentialIdHash:'a'.repeat(64),fingerprint:'SHA256:fixture'}
  const first=rememberRemoteKeys(db,[input,input])
  expect(first.previews).toEqual([])
  expect(first.savedIds).toHaveLength(1)
  const [id]=first.savedIds
  expect(id).toBe(input.credentialIdHash)
  for(const h of [host,second])await vault.bind(h,'fido:'+id,null)
  const local={id,publicKey,application:input.application,name:'master',username:host.username,deviceSerial:222}
  await vault.hardwareRecords([local])
  expect(rememberRemoteKeys(db,[{...input,name:'renamed'}]).savedIds).toEqual([id])
  expect(listFidoCredentials(db)).toEqual([{...local,name:'renamed'}])
  db.lock()
  const restored=workspace()
  await restored.db.initialize();await restored.db.unlock(pass)
  for(const h of [host,second]){
   expect((await restored.vault.resolve(h)).hardware).toMatchObject({id,name:'renamed',deviceSerial:222})
   expect((await restored.vault.forHost(h))?.name).toBe('renamed')
  }
 })
 it('binds two remote keys for one account and keeps both on verification, save and unlock',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const config=createDemo(), host={...config.hosts[0],protocol:'ssh' as const,auth:'password' as const,username:'root'}
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[host]}))
  const algorithm='sk-ssh-ed25519@openssh.com'
  const entries=['master','standby'].map((name,i)=>{
   const publicKey=algorithm+' '+Buffer.concat([Buffer.from(algorithm),Buffer.alloc(32,i+1),Buffer.from('ssh:fixture')].flatMap(data=>{
    const size=Buffer.alloc(4);size.writeUInt32BE(data.length);return [size,data]
   })).toString('base64')
   return remoteCredential(publicKey,'devops','mac',{username:'devops',name,credentialIdHash:String(i+1).repeat(64)})
  })
  const ids=entries.map(k=>'fido:'+k.id)
  rememberFidoCredentials(db,entries)
  expect(accountLoginHardware(listFidoCredentials(db),ids,'devops')).toEqual(entries)
  expect(()=>accountLoginHardware(entries,ids,'other')).toThrow('账号')
  const mixed=[entries[0],{...entries[1],remote:undefined}]
  expect(accountLoginHardware(mixed,ids,'devops')).toEqual(mixed)
  const updated=await vault.saveRotatedRoot(host,undefined,{port:host.port,username:'devops',credentialIds:ids})
  const target=updated!.hosts[0]
  expect((await vault.forHost(target))?.alternates).toEqual(ids.slice(1))
  await vault.bind(target,ids[0],ids,ids.slice(1))
  db.lock()
  const restored=workspace();await restored.db.initialize();await restored.db.unlock(pass)
  expect(await restored.vault.resolve(target)).toEqual({hardware:entries[0],backups:[entries[1]]})
  expect((await restored.vault.list(true)).map(k=>k.name)).toEqual(['master','standby'])
  for(const entry of entries)expect(await restored.vault.removeHardware(entry)).toBe(true)
  expect(await restored.vault.forHost(target)).toBeNull()
  const newIds=entries.map(entry=>{
   const read=rememberRemoteKeys(restored.db,[{...entry,credentialIdHash:entry.credentialIdHash!,publicKey:entry.publicKey!,fingerprint:'SHA256:fixture'}])
   expect(read.savedIds).toEqual([entry.credentialIdHash])
   return 'fido:'+read.savedIds[0]
  })
  await restored.vault.bind(target,newIds[0],null,newIds.slice(1))
  expect(await restored.vault.forHost(target)).toMatchObject({id:newIds[0],alternates:newIds.slice(1)})
 })
 it('consolidates legacy copies and rebinds primary and backup references atomically',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const host={...createDemo().hosts[0],protocol:'ssh' as const,auth:'key' as const,username:'operator'}
  const second={...host,id:randomUUID()}
  const algorithm='sk-ssh-ed25519@openssh.com'
  const key=algorithm+' '+Buffer.concat([Buffer.from(algorithm),Buffer.alloc(32,2),Buffer.from('ssh:fixture')].flatMap(data=>{
   const size=Buffer.alloc(4);size.writeUInt32BE(data.length);return [size,data]
  })).toString('base64')
  const mac=remoteCredential(key,host.username,'mac'),card=remoteCredential(key,host.username,'smartcard')
  const other={id:'b'.repeat(64),publicKey:'sk-ssh-ed25519@openssh.com AAAA',application:'ssh:backup',username:'operator',name:'backup'}
  rememberFidoCredentials(db,[mac,card,other])
  const ref='fido:'+mac.id
  await expect(vault.bind({...host,username:'wrong'},ref)).rejects.toThrow('账号')
  await expect(vault.bind(host,ref,null,['fido:'+card.id])).rejects.toThrow('备用')
  await vault.bind(host,ref,null)
  await vault.bind(second,'fido:'+other.id,null,['fido:'+card.id])
  expect(await vault.list(true)).toHaveLength(2)
  const raw=Buffer.from('fixture')
  const local={id:createHash('sha256').update(raw).digest('hex'),handle:raw.toString('base64'),username:'operator',publicKey:key,application:'ssh:fixture',name:'master'}
  await expect(vault.hardwareRecords([local],()=>{throw new Error('stale')})).rejects.toThrow('stale')
  expect((await vault.forHost(host))?.id).toBe(ref)
  await vault.hardwareRecords([local])
  db.lock()
  const restored=workspace()
  await restored.db.initialize();await restored.db.unlock(pass)
  expect(await restored.vault.resolve(host)).toEqual({hardware:local,backups:[]})
  expect(await restored.vault.resolve(second)).toEqual({hardware:other,backups:[local]})
  expect(listFidoCredentials(restored.db)).toHaveLength(2)
 })
 it('binds only SSH resident credentials, persists the remote account and removes bindings with the local key',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setup(pass,5)
  const handle=Buffer.from('fixture handle')
  const entry={id:createHash('sha256').update(handle).digest('hex'),application:'ssh:test',name:'test key',username:'display-account',publicKey:'sk-ssh-ed25519@openssh.com AAAA'}
  const site={...entry,id:'b'.repeat(64),application:'example.test',publicKey:undefined}
  rememberFidoCredentials(db,[entry,site])
  const host={...createDemo().hosts[0],protocol:'ssh' as const,auth:'key' as const,username:'remote-user'}
  const id='fido:'+entry.id
  expect((await vault.list(true)).map(e=>e.id)).toEqual([id])
  expect(await vault.list()).toEqual([])
  await expect(vault.bind(host,'fido:'+site.id)).rejects.toThrow()
  await expect(vault.resolveCredential({...host,protocol:'rdp'},id)).rejects.toThrow()
  await expect(vault.resolveCredential(host,id)).resolves.toEqual({hardware:entry,backups:[]})
  expect(await vault.forHost(host)).toBeNull()
  await vault.bind(host,id,null)
  const migrated={...entry,handle:handle.toString('base64'),deviceSerial:42}
  expect(()=>rememberFidoCredentials(db,[{...migrated,handle:'YmFk'}])).toThrow()
  expect(()=>rememberFidoCredentials(db,[{...migrated,deviceSerial:0}])).toThrow()
  rememberFidoCredentials(db,[migrated])
  rememberFidoCredentials(db,[entry])
  db.lock()
  const restarted=workspace();await restarted.db.initialize();await restarted.db.unlock(pass)
  expect((await restarted.vault.forHost(host))?.username).toBe(host.username)
  expect((await restarted.vault.resolve(host)).hardware).toEqual(migrated)
  expect(await restarted.vault.yubiKeyHostIds([host,{...host,id:'other'}])).toEqual([host.id])
  expect(await restarted.vault.yubiKeyHostIds([{...host,port:2222}])).toEqual([])
  expect(await restarted.vault.yubiKeyHostIds([{...host,username:'changed'}])).toEqual([])
  expect(await restarted.vault.forHost({...host,port:2222})).toBeNull()
  await expect(restarted.vault.removeHardware({...entry,name:'stale'})).rejects.toThrow()
  expect((await restarted.vault.forHost(host))?.id).toBe(id)
  await restarted.vault.removeHardware(entry)
  expect(await restarted.vault.yubiKeyHostIds([host])).toEqual([])
  rememberFidoCredentials(restarted.db,[entry])
  expect(await restarted.vault.forHost(host)).toBeNull()
 })
 it('rejects stale credential and snippet edits and deletes from another window',async()=>{
  const {db,vault,snippets}=workspace();await db.initialize();await db.setup(pass,5)
  const item=await vault.save({name:'fixture',kind:'password',username:'test',password:'fixture'})
  await vault.update(item.id,{name:item.name,username:'test',password:'new fixture',expectedRevision:item.revision})
  await expect(vault.update(item.id,{name:'stale',username:'test',expectedRevision:item.revision})).rejects.toThrow('已更改')
  await expect(vault.remove(item.id,item.revision)).rejects.toThrow('已更改')
  const host={...createDemo().hosts[0],id:'test',username:'test',auth:'password' as const}
  const other=await vault.save({name:'other',kind:'password',username:'test',password:'other'})
  await vault.bind(host,item.id,null)
  await expect(vault.bind(host,other.id,null)).rejects.toThrow('关联已更改')
  await expect(vault.unbind(host.id,other.id)).rejects.toThrow('关联已更改')
  expect((await vault.forHost(host))?.id).toBe(item.id)
  const original=await snippets.save({name:'first',command:'pwd'})
  await snippets.save({...original,name:'second',expectedUpdatedAt:original.updatedAt})
  await expect(snippets.save({...original,name:'stale',expectedUpdatedAt:original.updatedAt})).rejects.toThrow('已更改')
  await expect(snippets.remove(original.id,original.updatedAt)).rejects.toThrow('已更改')
 })
 it('holds document writes during backup verification and releases them on failure',async()=>{
  const {db}=workspace();await db.initialize();await db.setup(pass,5)
  const file=join(dir,'backup.db');await db.exportFile(file)
  const attempt=db.importBackup(db.inspectBackup(file),next)
  const data=JSON.stringify(createDemo())
  expect(()=>db.write('workspace-v1.json',data)).toThrow('正在导入')
  await expect(attempt).rejects.toThrow('主密码错误')
  db.write('workspace-v1.json',data);expect(db.read('workspace-v1.json')).toBe(data)
 })
 it('merges into the open workspace atomically and keeps its lock settings and active secrets',async()=>{
  const current=workspace(),source=workspace(join(dir,'incoming'))
  await current.db.initialize();await current.db.setup(pass,10)
  await source.db.initialize();await source.db.setup(next,5)
  const base=createDemo().hosts[0]
  const localHost={...base,id:'local',group:'group1',auth:'password' as const}
  const newHost={...localHost,id:'added',address:'fixture.invalid',group:'other'}
  const localSpace={version:1,theme:'light',demo:false,groups:[{id:'group1',name:'Servers',parent:''}],hosts:[localHost]}
  const remoteSpace={...localSpace,theme:'dark',groups:[{id:'other',name:'Servers',parent:''}],hosts:[{...localHost,name:'outdated',group:'other'},newHost]}
  current.db.write('workspace-v1.json',JSON.stringify(localSpace))
  source.db.write('workspace-v1.json',JSON.stringify(remoteSpace))
  await current.vault.remember(localHost,{password:'local-fixture'})
  await source.vault.remember(newHost,{password:'incoming-fixture'})
  current.db.write('known-hosts-v1.json',JSON.stringify({local:'current'}))
  source.db.write('known-hosts-v1.json',JSON.stringify({local:'obsolete',added:'another'}))
  const draft=current.db.rootDraft('session');draft.save('still-open')
  const backup=source.db.inspectBackup(source.db.file)
  const before=readFileSync(current.db.file)
  await expect(current.db.importBackup(backup,pass)).rejects.toThrow('主密码错误')
  expect(readFileSync(current.db.file)).toEqual(before)
  // An error in a later document must not commit any earlier records.
  source.db.write('known-rdp-certificates-v1.json',JSON.stringify({version:1,entries:[{}]}))
  await expect(current.db.importBackup(source.db.inspectBackup(source.db.file),next)).rejects.toThrow()
  expect(readFileSync(current.db.file)).toEqual(before)
  await current.db.importBackup(backup,next)
  expect(current.db.status()).toMatchObject({locked:false,lockMinutes:10})
  expect(draft.read()).toBe('still-open')
  const merged=JSON.parse(current.db.read('workspace-v1.json')!)
  expect(merged).toMatchObject({theme:'light',groups:localSpace.groups,hosts:[localHost,{...newHost,group:'group1'}]})
  expect(JSON.parse(current.db.read('known-hosts-v1.json')!)).toEqual({local:'current',added:'another'})
  expect(await current.vault.resolve(localHost)).toMatchObject({password:'local-fixture'})
  expect(await current.vault.resolve(newHost)).toMatchObject({password:'incoming-fixture'})
  const once=readFileSync(current.db.file)
  await current.db.importBackup(backup,next)
  expect(readFileSync(current.db.file).equals(once)).toBe(true)
  current.db.lock()
  await expect(current.db.unlock(next)).rejects.toThrow('主密码错误')
  await current.db.unlock(pass)
  expect(await current.vault.list()).toHaveLength(2)
 })
 it('starts empty with old workspace files present and restores only the selected database',async()=>{
  const {db,legacy,vault,snippets}=workspace(),host=createDemo().hosts[0]
  await legacy.setup(next,10)
  await new Snippets(join(dir,'snippets-v1.json'),legacy.protector).save({name:'old',command:'echo old'})
  writeFileSync(join(dir,'workspace-v1.json'),JSON.stringify(createDemo()))
  legacy.lock()
  await db.initialize()
  expect(db.status()).toEqual({configured:false,locked:true,lockMinutes:5})
  await expect(db.unlock(next)).rejects.toThrow('尚未初始化')
  await db.setup(pass,5)
  expect(db.read('workspace-v1.json')).toBeUndefined()
  expect(await snippets.list()).toEqual([])
  expect(await vault.list()).toEqual([])
  const entry=await vault.generate('test key','fixture-phrase',host.username)
  await vault.bind({...host,auth:'key'},entry.id)
  const grouped = createDemo()
  grouped.groups.push({id:'child', name:'服务器', parent:host.group})
  grouped.hosts[0].group = 'child'
  db.write('workspace-v1.json',JSON.stringify(grouped))
  const backup=join(dir,'backup.db')
  await db.exportFile(backup)
  await expect(db.exportFile(backup)).rejects.toThrow('已存在')
  const disk=readFileSync(backup)
  expect(disk.includes('SQLite format 3')).toBe(false)
  expect(disk.includes(host.name)).toBe(false)
  expect(disk.includes('PRIVATE KEY')).toBe(false)
  expect(native.read(backup)).not.toContain(host.name)
  const fresh=workspace(join(dir,'other'))
  writeFileSync(join(dir,'other','security-v1.json'),'invalid legacy data')
  await fresh.db.initialize()
  const staged=fresh.db.inspectBackup(backup)
  await expect(fresh.db.importBackup(staged,next)).rejects.toThrow('主密码错误')
  expect(fresh.db.status().configured).toBe(false)
  await fresh.db.importBackup(staged,pass)
  expect(fresh.db.status().locked).toBe(false)
  expect((await fresh.vault.forHost({...host,auth:'key'}))?.id).toBe(entry.id)
  expect(await fresh.vault.publicKey(entry.id)).toEqual(await vault.publicKey(entry.id))
  expect(fresh.db.read('workspace-v1.json')).toBe(JSON.stringify(grouped))
 })

 it('saves passwords and private keys in hardware-only mode and switches to a password and back without losing records',async()=>{
  const {db,vault}=workspace();await db.initialize()
  await expect(db.setupHardware([pair[0],pair[0]],5)).rejects.toThrow('不同')
  await db.setupHardware(pair,5)
  await vault.save({name:'test',username:'fixture',kind:'password',password:'stored value'})
  const generated=await vault.generate('key','','fixture')
  const snapshot=db.inspectBackup(db.file)
  expect(snapshot.auth.mode).toBe('yubikey')
  expect(native.read(db.file)).not.toContain('stored value')
  db.lock();native.inserted=otherPair[0];await expect(db.unlock('')).rejects.toThrow('钥匙不匹配')
  native.inserted=pair[1];await db.unlock('')
  expect(await vault.list()).toHaveLength(2)
  await db.changeMode('',next);db.lock()
  await db.unlock(next);expect((await vault.list()).some(e=>e.id===generated.id)).toBe(true)
  await db.changeMode(next,otherPair);db.lock()
  await expect(db.unlock(next)).rejects.toThrow('钥匙不匹配')
  native.inserted=otherPair[1];await db.unlock('')
  await expect(db.importBackup(snapshot,'')).rejects.toThrow('钥匙不匹配')
  native.inserted=pair[0]
  await db.importBackup(snapshot,'')
  expect(db.status().pairedKeys?.map(k=>k.serial)).toEqual([3,4])
  db.lock()
  await expect(db.unlock('')).rejects.toThrow('钥匙不匹配')
  native.inserted=otherPair[0]
  await db.unlock('')
  expect(await vault.list()).toHaveLength(2)
 })

 it('exports an unlocked hardware vault without a key and verifies the backup key on import',async()=>{
  const {db}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const file=join(dir,'hardware.db')
  native.inserted=otherPair[0]
  await db.exportFile(file)
  const backup=db.inspectBackup(file)
  const original=readFileSync(db.file)
  await expect(db.importBackup(backup,'')).rejects.toThrow('钥匙不匹配')
  expect(readFileSync(db.file)).toEqual(original)
  db.lock()
  await expect(db.exportFile(join(dir,'locked.db'))).rejects.toThrow('请先解锁')
  const fresh=workspace(join(dir,'restore'));await fresh.db.initialize()
  native.inserted=pair[1]
  await fresh.db.importBackup(backup,'')
  expect(fresh.db.status()).toMatchObject({mode:'yubikey',locked:false})
 })

 it('rejects modified snapshot metadata and a damaged backup without replacing the current database',async()=>{
  const {db}=workspace();await db.initialize();await db.setup(pass,5)
  const snapshot=db.inspectBackup(db.file);snapshot.lockMinutes=30
  const original=readFileSync(db.file)
  await expect(db.importBackup(snapshot,pass)).rejects.toThrow('校验失败')
  expect(readFileSync(db.file)).toEqual(original)
  const wrong=join(dir,'wrong.db');writeFileSync(wrong,Buffer.alloc(4096))
  expect(()=>db.inspectBackup(wrong)).toThrow()
  expect(db.status().locked).toBe(false)
 })
})

it('keeps the pending root password encrypted across lock and key rotation without exporting it',async()=>{
 const {db}=workspace()
 await db.initialize();await db.setup(pass,5)
 const draft=db.rootDraft('fixture-session')
 const before=native.read(db.file)
 draft.save('fixture-only-draft')
 expect(native.read(db.file)).toBe(before)
 db.lock()
 expect(()=>draft.read()).toThrow('解锁')
 await db.unlock(pass)
 await db.changePassword(pass,next)
 expect(draft.read()).toBe('fixture-only-draft')
 draft.clear()
 expect(()=>draft.read()).toThrow('释放')
})

it('freshly authenticates each session signature across password and hardware modes',async()=>{
 const {db}=workspace();await db.initialize();await db.setup(pass,5)
 const before=native.read(db.file), signal=new AbortController().signal
 db.storeElevationKey('session',Buffer.from('test-only-session-key'))
 expect(native.read(db.file)).toBe(before)
 const use=(password:string)=>db.withElevationKey('session',password,pem=>pem.toString(),signal)
 await expect(use(pass)).resolves.toBe('test-only-session-key')
 await expect(use(next)).rejects.toThrow('主密码错误')
 await db.changeMode(pass,pair)
 const hardware=vi.spyOn(native,'hardware')
 await expect(use('')).resolves.toBe('test-only-session-key')
 native.inserted=otherPair[0]
 await expect(use('')).rejects.toThrow('钥匙不匹配')
 native.inserted=pair[1]
 await expect(use('')).resolves.toBe('test-only-session-key')
 expect(hardware.mock.calls.map(call=>call[0])).toEqual(['open','open','open'])
 db.clearElevationKey('session')
 await expect(use('')).rejects.toThrow('释放')
})

it('protects VMRack credentials and cached account summaries across lock, rekey and backup restore',async()=>{
  const {db}=workspace();await db.initialize();await db.setup(pass,5)
  const name='vmrack-v1.json'
  const accounts=[
    {region:'la',accessKey:'vmrack-ak-first',secretKey:'first-vmrack-secret',alias:'private-first-label',transferToken:'private-fixture-transfer-token',summary:{email:'abc***@example.test',balanceCents:'91023845',updatedAt:'2026-12-09T03:12:45.123Z'},revision:'01234567-89ab-4cde-8000-0123456789ab'},
    {region:'la',accessKey:'vmrack-ak-second',secretKey:'second-vmrack-secret',alias:'private-second-label',revision:'01234567-89ab-4cde-8000-0123456789ac'},
  ]
  const profile=JSON.stringify({version:2,revision:accounts[0].revision,accounts})
  db.write(name,profile)
  await db.changePassword(pass,next)
  const backup=join(dir,'platform.db')
  await db.exportFile(backup)
  for(const path of [db.file,backup]){
    const bytes=native.read(path)
    for(const field of [accounts[0].transferToken!,...Object.values(accounts[0].summary!)]){
      expect(bytes).not.toContain(field)
      expect(readFileSync(path).includes(Buffer.from(field))).toBe(false)
    }
    for(const {accessKey,secretKey,alias} of accounts){
      for(const field of [accessKey,secretKey,alias])expect(bytes).not.toContain(field)
    }
  }
  db.lock()
  expect(()=>db.read(name)).toThrow('解锁')
  await db.unlock(next)
  db.write(name,'null')
  await db.importBackup(db.inspectBackup(backup),next)
  expect(db.status().locked).toBe(false)
  expect(db.read(name)).toEqual(profile)
})

describe('PIV key management',()=>{
 const signal=()=>new AbortController().signal
 it('creates a single-key workspace, encrypts names and restores the original single-key backup',async()=>{
  const {db}=workspace()
  await db.initialize()
  await expect(db.setupHardware([pair[0]],10,[' '])).rejects.toThrow('名称')
  await db.setupHardware([pair[0]],10,[' 日常办公 '])
  expect(db.status().pairedKeys).toEqual([{name:'日常办公',serial:1}])
  expect(native.read(db.file)).not.toContain('日常办公')
  const original=db.inspectBackup(db.file)
  await db.renameKey(1,'外出')
  await expect(db.renameKey(2,'备用')).rejects.toThrow('登记')
  db.lock()
  expect(db.status().pairedKeys).toBeUndefined()
  const reopened=workspace().db
  await reopened.initialize()
  native.inserted=pair[1]
  await expect(reopened.unlock('')).rejects.toThrow('不匹配')
  native.inserted=pair[0]
  await reopened.unlock('')
  expect(reopened.status().pairedKeys).toEqual([{name:'外出',serial:1}])
  const restored=workspace(join(dir,'restored')).db
  await restored.initialize()
  await restored.importBackup(original,'')
  expect(restored.status().pairedKeys).toEqual([{name:'日常办公',serial:1}])
 })
 it('requires the original for adding a backup, rejects duplicates and supports either key after commit',async()=>{
  const {db}=workspace()
  await db.initialize();await db.setup(pass,5)
  await db.changeMode(pass,[pair[0]],['工作'])
  native.inserted=pair[1]
  await expect(db.prepareKeyChange('add',signal())).rejects.toThrow('不匹配')
  native.inserted=pair[0]
  const draft=await db.prepareKeyChange('add',signal())
  await expect(draft.commit('未验证')).rejects.toThrow('验证')
  for(const key of [pair[0],{...pair[1],serial:1},{...pair[0],serial:2}]){
   native.inserted=key
   await expect(draft.register()).rejects.toThrow('尚未配对')
  }
  native.inserted=pair[1]
  expect(await draft.register()).toBe(2)
  await draft.commit('家中')
  expect(db.status().pairedKeys).toEqual([{name:'工作',serial:1},{name:'家中',serial:2}])
  await expect(draft.commit('重复')).rejects.toThrow('更改')
  for(const key of pair){db.lock();native.inserted=key;await db.unlock('')}
 })
 it('adds the eighth backup with backup approval and requires removal at capacity',async()=>{
  const {db}=workspace()
  const keys:Pair=[device(1),...Array.from({length:8},(_,i)=>device(i+2))]
  await db.initialize()
  await expect(db.setupHardware([...keys,device(11)],5)).rejects.toThrow('9')
  await expect(db.setupHardware([keys[0],...keys.slice(1,9),keys[7]],5)).rejects.toThrow('不同')
  const initial=keys.slice(0,8) as Pair
  await db.setupHardware(initial,5,initial.map(k=>'钥匙'+k.serial))
  native.inserted=keys[8]
  await expect(db.prepareKeyChange('add',signal())).rejects.toThrow('不匹配')
  native.inserted=keys[7]
  const add=await db.prepareKeyChange('add',signal())
  native.inserted=keys[8]
  await add.register()
  await add.commit('最后一把')
  await expect(db.prepareKeyChange('add',signal())).rejects.toThrow('上限')
  await db.renameKey(9,'远端备用')
  const backup=db.inspectBackup(db.file)
  for(const key of keys){db.lock();native.inserted=key;await db.unlock('')}
  expect(db.status().pairedKeys?.[8]).toEqual({serial:9,name:'远端备用'})
  native.inserted=keys[7]
  await db.removeKey(9,signal())
  const replace=await db.prepareKeyChange('add',signal())
  native.inserted=keys[6]
  await expect(replace.register()).rejects.toThrow('尚未配对')
  const replacement=device(11)
  native.inserted=replacement
  await replace.register()
  await replace.commit('新备用')
  db.lock()
  native.inserted=keys[8]
  await expect(db.unlock('')).rejects.toThrow('不匹配')
  const restored=workspace(join(dir,'restored')).db
  await restored.initialize()
  await restored.importBackup(backup,'')
  expect(restored.status().pairedKeys?.[8]).toEqual({serial:9,name:'远端备用'})
  for(const key of [keys[0],keys[7],replacement]){
   native.inserted=key
   db.lock()
   await db.unlock('')
   expect(db.status().pairedKeys?.map(k=>k.serial)).toEqual([...initial.map(k=>k.serial),11])
  }
 })
 it('restores and removes keys from an old 100-key backup without allowing additions',async()=>{
  const {db}=workspace()
  const keys:Pair=[device(1),...Array.from({length:99},(_,i)=>device(i+2))]
  const id=randomUUID(),key=randomBytes(32)
  const wrapped=await native.hardware('seal',signal(),keys,key,Buffer.from('termdesk/workspace/v1/'+id+'/hardware'))
  const auth={mode:'yubikey',keys,key:wrapped}
  const mac=createHmac('sha256',key).update(JSON.stringify([1,id,auth,5,{}])).digest('base64')
  const file=join(dir,'legacy.db')
  native.write(file,JSON.stringify({version:1,id,auth,lockMinutes:5,documents:{},mac}))
  await db.initialize()
  native.inserted=keys[99]
  await db.importBackup(db.inspectBackup(file),'')
  expect(db.status().pairedKeys).toHaveLength(100)
  await expect(db.prepareKeyChange('add',signal())).rejects.toThrow('上限')
  await db.removeKey(1,signal())
  const reopened=workspace().db
  await reopened.initialize()
  native.inserted=keys[99]
  await reopened.unlock('')
  expect(reopened.status().pairedKeys?.map(k=>k.serial)).toEqual(keys.slice(1).map(k=>k.serial))
  await expect(reopened.prepareKeyChange('add',signal())).rejects.toThrow('上限')
 })
 it('removes with any currently paired key and preserves the old backup and live data',async()=>{
  const {db}=workspace()
  const keys:Pair=[pair[0],pair[1],otherPair[0],otherPair[1]]
  await db.initialize();await db.setupHardware(keys,5,['主','甲','乙','丙'])
  db.write('known-hosts-v1.json','{"host":"record"}')
  const before=readFileSync(db.file),original=db.inspectBackup(db.file)
  const session=db.rootDraft('live')
  session.save('temporary')
  await expect(db.removeKey(100,signal())).rejects.toThrow('未登记')
  native.inserted=device(1)
  await expect(db.removeKey(1,signal())).rejects.toThrow('不匹配')
  native.inserted=device(99)
  await expect(db.removeKey(2,signal())).rejects.toThrow('不匹配')
  native.inserted=pair[0]
  const cancelled=new AbortController()
  cancelled.abort()
  await expect(db.removeKey(1,cancelled.signal)).rejects.toThrow()
  vi.spyOn(native,'write').mockImplementationOnce(()=>{throw Error('failed')})
  await expect(db.removeKey(1,signal())).rejects.toThrow('failed')
  expect(readFileSync(db.file)).toEqual(before)
  await db.removeKey(1,signal())
  expect(db.status().pairedKeys).toEqual([{serial:2,name:'甲'},{serial:3,name:'乙'},{serial:4,name:'丙'}])
  expect(db.inspectBackup(db.file).documents).not.toEqual(original.documents)
  expect(session.read()).toBe('temporary')
  db.lock();native.inserted=pair[0]
  await expect(db.unlock('')).rejects.toThrow('不匹配')
  for(const key of keys.slice(1)){native.inserted=key;db.lock();await db.unlock('')}
  native.inserted=pair[0]
  await db.importBackup(original,'')
  expect(db.status().pairedKeys?.map(k=>k.serial)).toEqual([2,3,4])
  await expect(db.removeKey(2,signal())).rejects.toThrow('不匹配')
  native.inserted=pair[1]
  await db.removeKey(2,signal())
  native.inserted=otherPair[1]
  await db.removeKey(3,signal())
  await expect(db.removeKey(4,signal())).rejects.toThrow('至少保留')
  expect(db.status().pairedKeys).toEqual([{serial:4,name:'丙'}])
  db.lock();native.inserted=pair[1]
  await expect(db.unlock('')).rejects.toThrow('不匹配')
  native.inserted=otherPair[1];await db.unlock('')
  expect(db.read('known-hosts-v1.json')).toBe('{"host":"record"}')
  expect(session.read()).toBe('temporary')
 })
 it('requires a current password at activation and expires dialog-specific approvals',async()=>{
  const {db}=workspace()
  await db.initialize()
  await db.setup(pass,5)
  await expect(db.prepareHardwareSwitch(next,signal())).rejects.toThrow('主密码错误')
  const cancelled=new AbortController()
  const closed=await db.prepareHardwareSwitch(pass,cancelled.signal)
  cancelled.abort()
  await expect(closed.commit(pair,['甲','乙'])).rejects.toThrow()
  const clock=vi.spyOn(performance,'now').mockReturnValue(100)
  try{
   const expired=await db.prepareHardwareSwitch(pass,signal())
   clock.mockReturnValue(60100)
   expect(expired.check).toThrow('已过期')
   await expect(expired.commit(pair,['甲','乙'])).rejects.toThrow('已过期')
   expect(db.status().mode).toBe('password')
   const fresh=await db.prepareHardwareSwitch(pass,signal())
   await fresh.commit(pair,['甲','乙'])
   await expect(fresh.commit(otherPair,['乙','丙'])).rejects.toThrow('更改')
   const draft=await db.prepareKeyChange('add',signal())
   const change=await db.preparePasswordSwitch(signal())
   native.inserted=otherPair[0]
   await draft.register()
   clock.mockReturnValue(120101)
   await expect(draft.commit('替换')).rejects.toThrow('已过期')
   await expect(change(next)).rejects.toThrow('已过期')
   expect(db.status().pairedKeys?.map(k=>k.serial)).toEqual([1,2])
  }finally{clock.mockRestore()}
 })
 it('requires fresh verification for single-key addition and invalidates approval on abort or lock',async()=>{
  const {db}=workspace()
  await db.initialize();await db.setupHardware([pair[0]],5,['原主钥匙'])
  native.inserted=otherPair[0]
  await expect(db.prepareKeyChange('add',signal())).rejects.toThrow('不匹配')
  const before=readFileSync(db.file)
  for(const cancel of ['close','lock','failure','commit']){
   native.inserted=pair[0]
   const controller=new AbortController()
   const draft=await db.prepareKeyChange('add',controller.signal)
   native.inserted=otherPair[0]
   await draft.register()
   if(cancel==='close')controller.abort()
   if(cancel==='lock'){db.lock();native.inserted=pair[0];await db.unlock('')}
   if(cancel==='failure')vi.spyOn(native,'write').mockImplementationOnce(()=>{throw Error('failed')})
   if(cancel==='commit'){await draft.commit('新备用');break}
   await expect(draft.commit('新备用')).rejects.toThrow()
   expect(readFileSync(db.file)).toEqual(before)
   expect(db.status().pairedKeys).toEqual([{name:'原主钥匙',serial:1}])
  }
  db.lock();native.inserted=pair[0]
  await db.unlock('');db.lock()
  native.inserted=otherPair[0];await db.unlock('')
  expect(db.status().pairedKeys).toEqual([{name:'原主钥匙',serial:1},{name:'新备用',serial:3}])
 })
 it.each(['primary','backup'] as const)('upgrades legacy pairs and replaces %s with only the other key available',async role=>{
  const {db}=workspace(),index=role==='primary'?0:1
  await db.initialize();await db.setupHardware(pair,5)
  db.write('known-hosts-v1.json','{"host":"current"}')
  const before=db.inspectBackup(db.file)
  expect(before.auth).not.toHaveProperty('names')
  db.lock();native.inserted=pair[1-index]!
  await db.unlock('')
  expect(db.status().pairedKeys?.map(k=>k.name)).toEqual(['主钥匙','备用钥匙'])
  const session=db.rootDraft('active')
  session.save('temporary')
  db.storeElevationKey('active',Buffer.from('session fixture'))
  native.inserted=otherPair[0]
  await expect(db.removeKey(pair[index].serial,signal())).rejects.toThrow('不匹配')
  native.inserted=pair[1-index]
  await db.removeKey(pair[index].serial,signal())
  db.lock();await db.unlock('')
  expect(db.status().primaryVacant).toBe(!index)
  const calls=vi.spyOn(native,'hardware')
  const draft=await db.prepareKeyChange(index?'add':'addPrimary',signal())
  native.inserted=otherPair[0]
  await draft.register()
  await draft.commit('新钥匙')
  expect(calls.mock.calls.map(c=>c[0])).toEqual(['open','pair','seal'])
  expect(db.inspectBackup(db.file).documents).not.toEqual(before.documents)
  expect(session.read()).toBe('temporary')
  expect(await db.withElevationKey('active','',key=>key.toString(),signal())).toBe('session fixture')
  db.lock();native.inserted=pair[index]
  await expect(db.unlock('')).rejects.toThrow('不匹配')
  for(const key of [otherPair[0],pair[1-index]!]){
   db.lock();native.inserted=key;await db.unlock('')
   expect(db.read('known-hosts-v1.json')).toBe('{"host":"current"}')
   expect(db.status().pairedKeys?.[index]).toEqual({name:'新钥匙',serial:3})
  }
 })
 it('requires a fresh original touch before accepting a password and cannot reuse a cancelled approval',async()=>{
  const {db}=workspace()
  await db.initialize();await db.setupHardware([pair[0]],5,['工作'])
  native.inserted=otherPair[0]
  await expect(db.preparePasswordSwitch(signal())).rejects.toThrow('不匹配')
  native.inserted=pair[0]
  const controller=new AbortController(),cancelled=await db.preparePasswordSwitch(controller.signal)
  controller.abort()
  await expect(cancelled(pass)).rejects.toThrow()
  const change=await db.preparePasswordSwitch(signal())
  native.inserted=otherPair[0]
  await change(pass)
  await expect(change(next)).rejects.toThrow()
  expect(db.status().pairedKeys).toBeUndefined()
  db.lock();await db.unlock(pass)
 })
 it('does not resurrect an old binding after the credential owner changes',async()=>{
  const {db,vault}=workspace()
  await db.initialize();await db.setup(pass,5)
  const space=createDemo(),host=space.hosts[0]
  host.auth='password';host.username='before'
  db.write('workspace-v1.json',JSON.stringify(space))
  const item=await vault.remember(host,{password:'before'})
  const backup=db.inspectBackup(db.file)
  await vault.update(item.id,{expectedRevision:item.revision,username:'after',name:'changed',password:'after'})
  for(let n=0;n<2;n++){
   expect(await db.importBackup(backup,pass)).toMatchObject({merge:{conflicts:1,skipped:1,added:0}})
   expect(await vault.forHost(host)).toBeNull()
   await expect(vault.resolve(host)).rejects.toThrow('没有可用')
  }
 })
 it('filters stale local bindings before deduplication and merges idempotently',async()=>{
  const {db,vault}=workspace(),source=workspace(join(dir,'incoming'))
  await db.initialize();await db.setup(pass,5)
  await source.db.initialize();await source.db.setup(next,5)
  const space=createDemo(),host=space.hosts[0]
  host.auth='password'
  for(const target of [db,source.db])target.write('workspace-v1.json',JSON.stringify(space))
  await vault.remember({...host,port:12000},{password:'old'})
  await source.vault.remember(host,{password:'current'})
  const backup=source.db.inspectBackup(source.db.file)
  expect(await db.importBackup(backup,next)).toMatchObject({merge:{removed:1,added:1,skipped:0}})
  expect(await vault.resolve(host)).toMatchObject({password:'current'})
  const first=db.read('credentials-v1.json')
  expect(await db.importBackup(backup,next)).toMatchObject({merge:{removed:0,added:0,skipped:1}})
  expect(db.read('credentials-v1.json')).toBe(first)
 })
 it('checks gateway identity, prunes stale lastLoginKey and preserves a matching key',async()=>{
  const current=workspace(),source=workspace(join(dir,'incoming'))
  await source.db.initialize();await source.db.setup(pass,5)
  const a=await source.vault.generate('a','','A'), b=await source.vault.generate('b','','B')
  await current.db.initialize();await current.db.importBackup(source.db.inspectBackup(source.db.file),pass)
  const replacement=await current.vault.generate('c','','C')
  const privateKey=JSON.parse(current.db.read('credentials-v1.json')!).entries.find((e:{id:string})=>e.id===replacement.id).privateKey
  await current.vault.update(a.id,{name:'rotated',username:'A',privateKey,expectedRevision:0})
  const id='a'.repeat(64)
  source.db.write('rdp-keys-v1.json',JSON.stringify({[id]:{port:43000,ids:[a.id,b.id],lastLoginKey:a.id}}))
  const backup=source.db.inspectBackup(source.db.file)
  const result=await current.db.importBackup(backup,pass)
  expect(result).toMatchObject({merge:{conflicts:1,added:1,details:[{type:'RDP 网关'}]}})
  expect(JSON.stringify(result)).not.toContain(privateKey)
  const data=current.db.read('rdp-keys-v1.json')!
  expect(JSON.parse(data)[id]).toEqual({port:43000,ids:[b.id]})
  await current.db.importBackup(backup,pass)
  expect(current.db.read('rdp-keys-v1.json')).toEqual(data)
 })
 it('keeps valid FIDO keys without silently promoting an alternate or blocking intentional restore',async()=>{
  const current=workspace(),source=workspace(join(dir,'incoming'))
  for(const {db} of [source,current]){await db.initialize();await db.setup(pass,5)}
  const space=createDemo(), [a,b]=space.hosts
  a.auth=b.auth='key'
  source.db.write('workspace-v1.json',JSON.stringify(space))
  const key={id:'a'.repeat(64),name:'main',username:'alias',application:'ssh:lab',publicKey:'sk-ssh-ed25519@openssh.com AAAA'}
  const backup={...key,id:'b'.repeat(64),name:'other'}
  rememberFidoCredentials(source.db,[key,backup])
  rememberFidoCredentials(current.db,[{...backup,publicKey:'sk-ssh-ed25519@openssh.com AQID'}])
  const refs=[key,backup].map(e=>'fido:'+e.id)
  await source.vault.bind(a,refs[0],null,[refs[1]])
  await source.vault.bind(b,refs[1],null,[refs[0]])
  const snapshot=source.db.inspectBackup(source.db.file)
  const result=await current.db.importBackup(snapshot,pass)
  expect(result).toMatchObject({merge:{added:1,conflicts:2,details:[{host:a.name,type:'FIDO2 备用钥匙'},{host:b.name,type:'FIDO2 主钥匙'}]}})
  expect(await current.vault.resolve(a)).toEqual({hardware:key,backups:[]})
  expect(await current.vault.forHost(b)).toBeNull()
  await current.vault.unbind(a.id)
  await current.db.importBackup(snapshot,pass)
  expect(await current.vault.resolve(a)).toEqual({hardware:key,backups:[]})
 })
 it('filters old endpoints before committing a merge without deleting standalone credentials',async()=>{
  const {db}=workspace(),source=workspace(join(dir,'incoming'))
  await db.initialize();await db.setup(pass,5)
  await source.db.initialize();await source.db.setup(next,5)
  const space=createDemo()
  const [a,b,c]=space.hosts
  for(const host of [a,b,c])host.auth='password'
  source.db.write('workspace-v1.json',JSON.stringify(space))
  for(const host of [a,b,c])await source.vault.remember(host,{password:'fixture-'+host.id})
  const roots=[a,b,c].map(({id,address,port})=>({hostId:id,address,port,password:'fixture'}))
  source.db.write('host-root-passwords-v1.json',JSON.stringify(roots))
  a.port++;b.address='other.invalid'
  db.write('workspace-v1.json',JSON.stringify(space))
  await db.importBackup(source.db.inspectBackup(source.db.file),next)
  expect(JSON.parse(db.read('host-root-passwords-v1.json')!)).toEqual([roots[2]])
  const data=JSON.parse(db.read('credentials-v1.json')!)
  expect(data.entries).toHaveLength(3)
  expect(data.bindings).toMatchObject([{hostId:c.id}])
 })
 it('relabels role defaults on removal but keeps custom names',async()=>{
  const {db}=workspace()
  await db.initialize();await db.setupHardware([...pair,...otherPair],5,['主钥匙','备用钥匙 1','备用钥匙 2','办公室'])
  native.inserted=pair[1]
  await db.removeKey(1,signal())
  expect(db.status().pairedKeys?.map(key=>key.name)).toEqual(['备用钥匙 1','备用钥匙 2','办公室'])
 })
 it('merges independently paired backups without replacing current identities, names or local records',async()=>{
  const {db}=workspace(),incoming=workspace(join(dir,'other')).db
  await db.initialize();await db.setupHardware([pair[0]],10,['本地'])
  await incoming.initialize();await incoming.setupHardware(otherPair,5,['来源','备用'])
  db.write('known-hosts-v1.json','{"host":"current"}')
  incoming.write('known-hosts-v1.json','{"host":"old","incoming":"new"}')
  const backup=incoming.inspectBackup(incoming.file)
  const before=readFileSync(db.file)
  await expect(db.importBackup(backup,'')).rejects.toThrow('不匹配')
  expect(readFileSync(db.file)).toEqual(before)
  native.inserted=otherPair[1]
  await db.importBackup(backup,'')
  db.lock()
  await expect(db.unlock('')).rejects.toThrow('不匹配')
  native.inserted=pair[0];await db.unlock('')
  expect(db.status()).toMatchObject({pairedKeys:[{name:'本地',serial:1}],lockMinutes:10})
  expect(JSON.parse(db.read('known-hosts-v1.json')!)).toEqual({host:'current',incoming:'new'})
 })
})
