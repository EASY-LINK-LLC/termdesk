import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest'
import { mkdtempSync,readFileSync,rmSync,writeFileSync,mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createECDH, createHash } from 'node:crypto'
import { SecureNative,type HardwareKey,type Pair } from '../src/main/secureNative'
import { WorkspaceDatabase } from '../src/main/workspaceDatabase'
import { SecurityManager } from '../src/main/security'
import { Vault } from '../src/main/vault'
import { fidoDocument, listFidoCredentials, rememberFidoCredentials } from '../src/main/fidoCredentials'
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
  if(action==='seal')return Buffer.concat([Buffer.from('v3:'),data!,aad!]).toString('base64')
  if(!keys?.some(k=>k.public===this.inserted.public)||!data!.subarray(35).equals(aad!))throw Error('钥匙不匹配')
  return data!.subarray(3,35).toString('base64')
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
 it('selects SSH keys by account and binds a software login after initialization',async()=>{
  const {db,vault}=workspace();await db.initialize();await db.setupHardware(pair,5)
  const config=createDemo(), host={...config.hosts[0],username:'root',auth:'password' as const}
  db.write('workspace-v1.json',JSON.stringify({...config,hosts:[host]}))
  const key=await vault.generate('root','', 'operator')
  const password=await vault.save({kind:'password',name:'operator',username:'operator',password:'fixture'})
  await expect(vault.accountPublicKeys('root',[key.id])).rejects.toThrow('用户名')
  await expect(vault.accountPublicKeys('operator',[password.id])).rejects.toThrow()
  expect(await vault.accountPublicKeys('operator',[key.id])).toEqual([await vault.publicKey(key.id)])
  await vault.saveRotatedRoot(host,'fixture-password',{username:'operator',port:24000,credentialIds:[key.id]})
  const [updated]=JSON.parse(db.read('workspace-v1.json')!).hosts
  expect((await vault.forHost(updated))?.id).toBe(key.id)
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
  const login={port:34567,username:'devops',credentialIds:refs}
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
  expect(await restarted.vault.forHost({...host,port:2222})).toBeNull()
  await expect(restarted.vault.removeHardware({...entry,name:'stale'})).rejects.toThrow()
  expect((await restarted.vault.forHost(host))?.id).toBe(id)
  await restarted.vault.removeHardware(entry)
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
  await expect(db.importBackup(snapshot,'')).rejects.toThrow('相同的主备钥匙')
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
