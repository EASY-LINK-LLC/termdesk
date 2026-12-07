import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SecurityManager } from '../src/main/security'
import { WorkspaceDatabase } from '../src/main/workspaceDatabase'
import { SecureNative } from '../src/main/secureNative'
import type { Protector } from '../src/main/vault'
import { Vault } from '../src/main/vault'
import { Snippets } from '../src/main/snippets'
import type { SecurityState } from '../src/shared/security'

const master='test-master-password',replacement='different-master-password'
const DATA_PREFIX='TermDesk-Master-v1:'
class FakeSystem implements Protector {
 enabled=true
 beforeDecrypt?:()=>Promise<void>
 private key=randomBytes(32)
 async available(){return this.enabled}
 async encrypt(value:string){
  if(!this.enabled)throw new Error('test backend unavailable')
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.key,iv)
  const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()])
  return Buffer.concat([iv,encrypted,cipher.getAuthTag()])
 }
 async decrypt(value:Buffer){
  await this.beforeDecrypt?.()
  if(!this.enabled)throw new Error('test backend unavailable')
  const decipher=createDecipheriv('aes-256-gcm',this.key,value.subarray(0,12))
  decipher.setAuthTag(value.subarray(-16))
  return{result:Buffer.concat([decipher.update(value.subarray(12,-16)),decipher.final()]).toString('utf8')}
 }
 blockDecrypt(){
  let enter!:()=>void,release!:()=>void
  const entered=new Promise<void>(resolve=>enter=resolve),waiting=new Promise<void>(resolve=>release=resolve)
  this.beforeDecrypt=async()=>{this.beforeDecrypt=undefined;enter();await waiting}
  return{entered,release}
 }
}
let folder:string,file:string,credentials:string,snippets:string,base:FakeSystem
const legacyCredentials=()=>JSON.stringify({version:1,entries:[{id:'credential-1',name:'test entry',username:'tester',kind:'password',password:'legacy-test-secret',created:1}],bindings:[]})
const legacySnippets=()=>JSON.stringify({version:1,entries:[{id:'00112233-4455-6677-8899-aabbccddeeff',name:'test snippet',command:'echo test-only',createdAt:1,updatedAt:1}]})
async function saveCurrent(target:string,plain:string,security:SecurityManager){await writeFile(target,JSON.stringify({version:1,protection:'master-v2',encrypted:(await security.protector.encrypt(plain)).toString('base64')}))}
async function saveLegacy(target:string,plain:string){await writeFile(target,JSON.stringify({version:1,encrypted:(await base.encrypt(plain)).toString('base64')}),{mode:0o600})}
function manager(changed?:(state:SecurityState)=>void,now?:()=>number){return new SecurityManager(file,[credentials,snippets],changed,now)}
async function payload(target:string){const envelope=JSON.parse(await readFile(target,'utf8'));return {result:Buffer.from(envelope.encrypted,'base64').toString('utf8')}}
beforeEach(async()=>{folder=await mkdtemp(join(tmpdir(),'termdesk-security-'));file=join(folder,'security-v1.json');credentials=join(folder,'credentials-v1.json');snippets=join(folder,'snippets-v1.json');base=new FakeSystem()})
afterEach(async()=>{await rm(folder,{recursive:true,force:true})})

describe('master password security manager',()=>{
 it('writes and reopens actual Vault and Snippets stores across lock and password changes',async()=>{
  const host={id:'integration-host',name:'Test host',address:'192.0.2.1',port:22,username:'tester',auth:'password' as const,group:'',tags:[],favorite:false,note:''}
  const security=manager();await security.setup(master,5)
  const legacyVault=new Vault(credentials,security.protector),legacyCommands=new Snippets(snippets,security.protector)
  const credential=await legacyVault.save({name:'Test credential',username:'tester',kind:'password',password:'integration-test-password'})
  await legacyVault.bind(host,credential.id)
  const command=await legacyCommands.save({name:'Test command',command:'echo integration-test'})
  const securedVault=new Vault(credentials,security.protector),securedCommands=new Snippets(snippets,security.protector)
  expect((await securedVault.resolve(host)).password).toBe('integration-test-password')
  expect((await securedCommands.list())[0].id).toBe(command.id)
  await securedVault.update(credential.id,{name:'Edited credential',username:'tester',password:'updated-test-password'})
  await securedCommands.save({id:command.id,name:'Edited command',command:'echo changed-test'})
  security.lock()
  await expect(securedVault.list()).rejects.toThrow('安全存储不可用')
  await expect(securedCommands.list()).rejects.toThrow('安全存储不可用')
  await security.unlock(master);await security.changePassword(master,replacement);security.lock();await security.unlock(replacement)
  expect((await securedVault.resolve(host)).password).toBe('updated-test-password')
  expect((await securedCommands.list())[0].command).toBe('echo changed-test')
  expect(await readFile(credentials,'utf8')).not.toContain('updated-test-password')
 })
 it('starts unconfigured and locked, validates input without creating a file',async()=>{
  const security=manager();await security.initialize()
  expect(security.status()).toEqual({configured:false,locked:true,lockMinutes:5})
  expect(await security.protector.available()).toBe(false)
  expect(()=>security.assertUnlocked()).toThrow('请先设置主密码')
  await expect(security.setup('short',5)).rejects.toThrow('8–1024')
  await expect(security.setup('😀😀😀😀',5)).rejects.toThrow('8–1024')
  await expect(security.setup('x'.repeat(1025),5)).rejects.toThrow('8–1024')
  for(const value of [0,2,60,'5',undefined,NaN])await expect(security.setup(master,value)).rejects.toThrow('1、5、10 或 30')
  await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'})
 })

 it('does not modify configuration or stores on wrong passwords and wipes the live key when locked',async()=>{
  const security=manager();await security.setup(master,5)
  await saveCurrent(credentials,legacyCredentials(),security)
  const before=await Promise.all([readFile(file),readFile(credentials)])
  const held=(security as unknown as{dataKey:Buffer}).dataKey
  security.lock()
  expect(held.every(value=>value===0)).toBe(true)
  await expect(security.unlock('incorrect-password')).rejects.toThrow('主密码错误')
  expect(security.status().locked).toBe(true)
  expect(await Promise.all([readFile(file),readFile(credentials)])).toEqual(before)
  await security.unlock(master)
  expect(security.status().locked).toBe(false)
 })

 it('uses authenticated master encryption and never accepts legacy ciphertext through its normal protector',async()=>{
  const security=manager();await security.setup(master,5)
  const encrypted=await security.protector.encrypt('business-test-secret')
  const outer={result:encrypted.toString()}
  expect(outer.result.startsWith(DATA_PREFIX)).toBe(true);expect(outer.result).not.toContain('business-test-secret')
  expect(await security.protector.decrypt(encrypted)).toEqual({result:'business-test-secret'})
  await expect(security.protector.decrypt(await base.encrypt(legacyCredentials()))).rejects.toThrow('格式损坏')
  security.lock()
  expect(await security.protector.available()).toBe(false)
  await expect(security.protector.encrypt('test')).rejects.toThrow('已锁定')
  await expect(security.protector.decrypt(encrypted)).rejects.toThrow('已锁定')
  await security.unlock(master)
  expect(await security.protector.decrypt(encrypted)).toEqual({result:'business-test-secret'})
 })

 it('changes only the wrapped data key when changing the password',async()=>{
  const security=manager();await security.setup(master,5)
  await saveCurrent(credentials,legacyCredentials(),security);await saveCurrent(snippets,legacySnippets(),security)
  const original=await Promise.all([readFile(file),readFile(credentials),readFile(snippets)])
  await expect(security.changePassword('incorrect-password',replacement)).rejects.toThrow('主密码错误')
  expect(await Promise.all([readFile(file),readFile(credentials),readFile(snippets)])).toEqual(original)
  await security.changePassword(master,replacement)
  expect(await readFile(file)).not.toEqual(original[0])
  expect(await Promise.all([readFile(credentials),readFile(snippets)])).toEqual(original.slice(1))
  security.lock();await expect(security.unlock(master)).rejects.toThrow('主密码错误');await security.unlock(replacement)
  const envelope=JSON.parse(await readFile(credentials,'utf8'))
  expect((await security.protector.decrypt(Buffer.from(envelope.encrypted,'base64'))).result).toBe(legacyCredentials())
 })

 it.each([1,5,10,30] as const)('locks at the %i minute boundary and activity postpones it',async value=>{
  let clock=1000
  const security=manager(undefined,()=>clock);await security.setup(master,5);await security.setLockMinutes(value)
  const restarted=manager();await restarted.initialize();expect(restarted.status().lockMinutes).toBe(value)
  clock+=value*60_000-1;security.checkIdle();expect(security.status().locked).toBe(false)
  security.activity();clock+=value*60_000-1;security.checkIdle();expect(security.status().locked).toBe(false)
  clock++;security.checkIdle();expect(security.status().locked).toBe(true)
  security.activity();expect(security.status().locked).toBe(true)
 })

 it('checks expiry before accepting activity or encrypted operations',async()=>{
  let clock=0
  const security=manager(undefined,()=>clock);await security.setup(master,1)
  clock=60_000;security.activity()
  expect(security.status().locked).toBe(true)
  await security.unlock(master);clock+=60_000
  await expect(security.protector.encrypt('expired-test')).rejects.toThrow('已锁定')
 })

 it('treats shortening the lock timeout as activity instead of locking after committing the new setting',async()=>{
  let clock=0
  const security=manager(undefined,()=>clock);await security.setup(master,30)
  clock=2*60_000
  await expect(security.setLockMinutes(1)).resolves.toEqual({configured:true,locked:false,lockMinutes:1})
  clock+=59_999;security.checkIdle();expect(security.status().locked).toBe(false)
  clock++;security.checkIdle();expect(security.status().locked).toBe(true)
 })

 it('preserves damaged configuration and fails closed without allowing setup to overwrite it',async()=>{
  await writeFile(file,'damaged configuration')
  const security=manager();await security.initialize()
  expect(security.status()).toMatchObject({configured:true,locked:true,error:expect.stringContaining('原文件已保留')})
  await expect(security.setup(master,5)).rejects.toThrow('原文件已保留')
  await expect(security.unlock(master)).rejects.toThrow('原文件已保留')
  expect(await readFile(file,'utf8')).toBe('damaged configuration')
 })

 it('preserves existing data when its configuration is missing',async()=>{
  await saveLegacy(credentials,legacyCredentials())
  const original=await readFile(credentials),security=manager()
  await security.initialize()
  await expect(security.setup(master,5)).rejects.toThrow('缺少配套安全配置')
  expect(await readFile(credentials)).toEqual(original)
  await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'})
 })
 it.each([true,false])('does not downgrade damaged master ciphertext to legacy (outer marker: %s)',async marker=>{
  const security=manager();await security.setup(master,5)
  await saveCurrent(credentials,legacyCredentials(),security)
  const envelope=JSON.parse(await readFile(credentials,'utf8')),outer=await payload(credentials)
  const value=JSON.parse(outer.result.slice(DATA_PREFIX.length));value.tag=Buffer.alloc(16).toString('base64')
  envelope.encrypted=Buffer.from(DATA_PREFIX+JSON.stringify(value)).toString('base64')
  if(!marker)delete envelope.protection
  await writeFile(credentials,JSON.stringify(envelope))
  const damaged=await readFile(credentials);security.lock()
  await expect(security.unlock(master)).rejects.toThrow('原文件已保留')
  expect(security.status().locked).toBe(true);expect(await readFile(credentials)).toEqual(damaged)
 })

 it('rejects legacy plaintext substituted under an explicit master format marker',async()=>{
  const security=manager();await security.setup(master,5)
  await saveCurrent(credentials,legacyCredentials(),security)
  const damaged=JSON.stringify({version:1,protection:'master-v1',encrypted:(await base.encrypt(legacyCredentials())).toString('base64')})
  await writeFile(credentials,damaged);security.lock()
  await expect(security.unlock(master)).rejects.toThrow('旧版系统密钥')
  expect(await readFile(credentials,'utf8')).toBe(damaged)
 })

 it('cancels pending setup when the workspace locks',async()=>{
  const security=manager();await security.initialize()
  const pending=security.setup(master,5);security.lock()
  await expect(pending).rejects.toThrow('操作已取消')
  await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'})
 })

 it('cancels both a running unlock and old queued unlocks after locking again',async()=>{
  const security=manager();await security.setup(master,5);security.lock()
  const first=security.unlock(master),second=security.unlock(master)
  const expected=Promise.all([expect(first).rejects.toThrow('操作已取消'),expect(second).rejects.toThrow('操作已取消')])
  security.lock();await expected;await security.whenIdle()
  expect(security.status().locked).toBe(true)
  await security.unlock(master);expect(security.status().locked).toBe(false)
 })

 it.each(['settings','password'] as const)('does not commit a late %s operation after lock',async operation=>{
  const security=manager();await security.setup(master,5)
  const original=await readFile(file)
  const pending=operation==='settings'?security.setLockMinutes(30):security.changePassword(master,replacement)
  const expected=expect(pending).rejects.toThrow('操作已取消')
  security.lock();await expected
  expect(await readFile(file)).toEqual(original);expect(security.status().locked).toBe(true)
  await security.unlock(master)
 })

 it('sets up, restarts, unlocks, and reads secrets without a system storage provider',async()=>{
  base.enabled=false
  const security=manager();await security.setup(master,5)
  const encrypted=await security.protector.encrypt('test')
  const restarted=manager();await restarted.initialize()
  expect(restarted.status()).toEqual({configured:true,locked:true,lockMinutes:5})
  await restarted.unlock(master)
  expect((await restarted.protector.decrypt(encrypted)).result).toBe('test')
 })

 it('leaves a system-encrypted workspace locked without opening a platform credential store',async()=>{
  const original=JSON.stringify({version:1,kind:'termdesk-security',encrypted:'c2VjcmV0'})
  await writeFile(file,original)
  const security=manager();await security.initialize()
  expect(security.status()).toMatchObject({configured:true,locked:true})
  await expect(security.unlock(master)).rejects.toThrow('旧版系统密钥')
  await expect(security.setup(replacement,5)).rejects.toThrow('旧版系统密钥')
  expect(await readFile(file,'utf8')).toBe(original)
 })
 it('rejects authentication of modified lock settings',async()=>{
  const security=manager();await security.setup(master,5)
  const envelope=JSON.parse(await readFile(file,'utf8'));envelope.config.lockMinutes=30
  await writeFile(file,JSON.stringify(envelope))
  const restart=manager();await restart.initialize();await expect(restart.unlock(master)).rejects.toThrow('安全配置')
 })
})


describe('explicit Windows workspace migration', () => {
 async function fixture() {
  const original=manager()
  await original.setup(master,10)
  const config=JSON.parse(await readFile(file,'utf8')).config
  const wrapped=await original.protector.encrypt(legacyCredentials())
  await writeFile(credentials,JSON.stringify({version:1,protection:'master-v1',encrypted:(await base.encrypt(wrapped.toString())).toString('base64')}))
  await saveLegacy(snippets,legacySnippets())
  const encrypted=await base.encrypt('TermDesk-Security-v1:'+JSON.stringify(config))
  await writeFile(file,JSON.stringify({version:1,kind:'termdesk-security',encrypted:encrypted.toString('base64')}))
  const decrypt=vi.fn((data:Buffer)=>base.decrypt(data))
  const reopen=()=>new SecurityManager(file,[credentials,snippets],undefined,Date.now,decrypt)
  const snapshot=()=>Promise.all([file,credentials,snippets].map(path=>readFile(path)))
  return {decrypt,reopen,snapshot}
 }

 it('opens a system-protected JSON workspace in SQLCipher only after explicit migration', async () => {
  const { decrypt, reopen, snapshot } = await fixture()
  const before = await snapshot()
  const helper = process.platform === 'win32' ? 'termdesk-security.exe' : 'termdesk-security'
  const native = new SecureNative(join(process.cwd(), 'native/resources', process.platform + '-' + process.arch, helper))
  const openDatabase = () => new WorkspaceDatabase(folder, native, reopen(), () => {})
  const database = openDatabase()
  await database.initialize()
  expect(database.status().migrationRequired).toBe(true)
  await expect(database.unlock(master)).rejects.toThrow('迁移并解锁')
  expect(decrypt).not.toHaveBeenCalled()
  await expect(database.migrateAndUnlock(replacement)).rejects.toThrow('主密码错误')
  expect(await snapshot()).toEqual(before)
  await expect(stat(database.file)).rejects.toMatchObject({code: 'ENOENT'})
  await database.migrateAndUnlock(master)
  expect(database.read('credentials-v1.json')).toEqual(legacyCredentials())
  expect(database.read('snippets-v1.json')).toEqual(legacySnippets())
  database.lock()
  decrypt.mockClear()
  base.enabled = false
  const restarted = openDatabase()
  await restarted.initialize()
  await restarted.unlock(master)
  expect(restarted.status()).toMatchObject({mode: 'password', locked: false, lockMinutes: 10})
  expect(restarted.read('credentials-v1.json')).toEqual(legacyCredentials())
  expect(decrypt).not.toHaveBeenCalled()
 })

 it('uses Windows only on explicit migration, verifies the old password first and preserves both store formats',async()=>{
  const {decrypt,reopen,snapshot}=await fixture(), before=await snapshot()
  const security=reopen()
  await security.initialize()
  expect(security.status()).toMatchObject({locked:true,migrationRequired:true})
  await expect(security.unlock(master)).rejects.toThrow('迁移并解锁')
  await expect(security.setup(replacement,5)).rejects.toThrow()
  expect(decrypt).not.toHaveBeenCalled()
  await expect(security.migrateAndUnlock(replacement)).rejects.toThrow('主密码错误')
  expect(decrypt).toHaveBeenCalledTimes(1)
  expect(await snapshot()).toEqual(before)
  await expect(security.migrateAndUnlock(master)).resolves.toEqual({configured:true,locked:false,lockMinutes:10})
  expect(decrypt).toHaveBeenCalledTimes(4)
  const stale=reopen()
  await stale.initialize()
  await expect(stale.migrateAndUnlock(master)).rejects.toThrow('无需迁移')
  base.enabled=false
  await stale.unlock(master)
  for(const [path,plain] of [[credentials,legacyCredentials()],[snippets,legacySnippets()]]){
   const {result}=await payload(path)
   expect(result.startsWith(DATA_PREFIX)).toBe(true)
   expect(await stale.protector.decrypt(Buffer.from(result))).toEqual({result:plain})
  }
  expect(decrypt).toHaveBeenCalledTimes(4)
 })

 it('keeps every original file if the system key is unavailable or a later store fails validation',async()=>{
  const {reopen,snapshot}=await fixture(),security=reopen(),before=await snapshot()
  base.enabled=false
  await expect(security.migrateAndUnlock(master)).rejects.toThrow('系统密钥')
  expect(await snapshot()).toEqual(before)
  base.enabled=true
  await saveLegacy(snippets,'{"version":1,"entries":[{}]}')
  const damaged=await snapshot()
  await expect(security.migrateAndUnlock(master)).rejects.toThrow('迁移未完成')
  expect(await snapshot()).toEqual(damaged)
  expect(security.status().locked).toBe(true)
 })

 it('resumes after one store was converted and a restart interrupted the second write',async()=>{
  const {reopen,snapshot}=await fixture(),security=reopen(),before=await snapshot()
  const target=security as unknown as {atomic(file:string,content:string,revision:number):Promise<void>}
  const write=target.atomic.bind(security)
  vi.spyOn(target,'atomic').mockImplementation(async(path,content,revision)=>{
   if(path===snippets)throw new Error('simulated full disk')
   return write(path,content,revision)
  })
  await expect(security.migrateAndUnlock(master)).rejects.toThrow('迁移未完成')
  const partial=await snapshot()
  expect(partial[0]).toEqual(before[0])
  expect(partial[1]).not.toEqual(before[1])
  expect(partial[2]).toEqual(before[2])
  const restarted=reopen()
  await restarted.migrateAndUnlock(master)
  expect((await snapshot())[1]).toEqual(partial[1])
  expect((await restarted.protector.decrypt(Buffer.from((await payload(snippets)).result))).result).toBe(legacySnippets())
 })

 it('requires explicit approval to resume a signed 0.1.15 pending migration',async()=>{
  const original=manager()
  await original.setup(master,5)
  const key=(original as unknown as {dataKey:Buffer}).dataKey
  const disk=JSON.parse(await readFile(file,'utf8'))
  disk.pendingMigration=true
  disk.mac=createHmac('sha256',key).update('termdesk:master:config:v2').update(JSON.stringify([disk.config,true])).digest('base64')
  await writeFile(file,JSON.stringify(disk))
  await saveLegacy(snippets,legacySnippets())
  const decrypt=vi.fn((data:Buffer)=>base.decrypt(data))
  const resumed=new SecurityManager(file,[credentials,snippets],undefined,Date.now,decrypt)
  await resumed.initialize()
  expect(resumed.status().migrationRequired).toBe(true)
  await expect(resumed.unlock(master)).rejects.toThrow('迁移并解锁')
  await expect(resumed.migrateAndUnlock(replacement)).rejects.toThrow('主密码错误')
  expect(decrypt).not.toHaveBeenCalled()
  await resumed.migrateAndUnlock(master)
  expect(decrypt).toHaveBeenCalledTimes(1)
  expect(JSON.parse(await readFile(file,'utf8')).pendingMigration).toBe(false)
 })

 it.each(['master-v1','master-v2'])('rejects substituted system-only content under a %s marker',async marker=>{
  const {reopen,snapshot}=await fixture()
  await saveLegacy(credentials,legacyCredentials())
  const blob=JSON.parse(await readFile(credentials,'utf8'))
  await writeFile(credentials,JSON.stringify({...blob,protection:marker}))
  const before=await snapshot(),security=reopen()
  await expect(security.migrateAndUnlock(master)).rejects.toThrow('格式损坏')
  expect(await snapshot()).toEqual(before)
  expect(security.status().locked).toBe(true)
 })

 it('cancels on lock during a system call without committing or admitting the workspace',async()=>{
  const {reopen,snapshot}=await fixture(),security=reopen(),before=await snapshot(),gate=base.blockDecrypt()
  const pending=security.migrateAndUnlock(master)
  await gate.entered
  security.lock()
  gate.release()
  await expect(pending).rejects.toThrow('操作已取消')
  expect(await snapshot()).toEqual(before)
 })

 it('refuses to write from a stale lock screen after a different process migrated and changed the password',async()=>{
  const {reopen,snapshot}=await fixture(),stale=reopen(),other=reopen()
  await stale.initialize()
  await other.migrateAndUnlock(master)
  await other.changePassword(master,replacement)
  const after=await snapshot()
  await expect(stale.migrateAndUnlock(master)).rejects.toThrow('配置已变更')
  expect(await snapshot()).toEqual(after)
 })
})
