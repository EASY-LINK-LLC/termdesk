import { beforeEach, afterEach, it, expect } from 'vitest'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Vault, type Protector } from '../src/main/vault'
import type { Host } from '../src/shared/model'
let dir:string,file:string,vault:Vault,provider:Protector,available:boolean,failEncrypt:boolean
const host:Host={id:'host1',name:'198.51.100.7',address:'198.51.100.7',port:22,username:'qa-user',auth:'password',group:'',tags:[],favorite:false,note:''}
beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'termdesk-vault-'));file=join(dir,'vault.json');available=true;failEncrypt=false;const key=randomBytes(32);provider={available:async()=>available,encrypt:async value=>{if(failEncrypt)throw Error('test');const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,c.update(value,'utf8'),c.final(),c.getAuthTag()])},decrypt:async value=>{const iv=value.subarray(0,12),tag=value.subarray(-16),d=createDecipheriv('aes-256-gcm',key,iv);d.setAuthTag(tag);return{result:Buffer.concat([d.update(value.subarray(12,-16)),d.final()]).toString()}}};vault=new Vault(file,provider)})
afterEach(async()=>rm(dir,{recursive:true,force:true}))
it('persists only encrypted bytes and returns metadata without credentials',async()=>{
 const saved=await vault.remember(host,{password:'unique-test-secret'})
 const disk=await readFile(file,'utf8');expect(disk).not.toContain('unique-test-secret');expect(disk).not.toContain('qa-user');expect(JSON.stringify(await vault.list())).not.toContain('unique-test-secret');expect(JSON.stringify(saved)).not.toContain('password":"unique-test-secret')
 const afterRestart=new Vault(file,provider);expect(await afterRestart.resolve(host)).toEqual({password:'unique-test-secret',privateKey:undefined,passphrase:undefined});expect((await afterRestart.forHost(host))?.id).toBe(saved.id)
})
it.each(['address','username','port','auth'])('does not reuse a credential after %s changes',async field=>{await vault.remember(host,{password:'test-only'});const changed={...host,[field]:field==='port'?2222:field==='auth'?'key':'changed'};expect(await vault.forHost(changed as Host)).toBe(null);await expect(vault.resolve(changed as Host)).rejects.toThrow('没有可用')})
it('fails closed when encryption is unavailable or vault is damaged',async()=>{available=false;await expect(vault.remember(host,{password:'test-only'})).rejects.toThrow('安全存储不可用');await expect(readFile(file)).rejects.toThrow();available=true;await vault.remember(host,{password:'test-only'});const encrypted=await readFile(file,'utf8');await writeFile(file,'corrupt');await expect(vault.list()).rejects.toThrow('无法解密');await expect(vault.save({username:host.username,kind:'password',name:'new',password:'test'})).rejects.toThrow();expect(await readFile(file,'utf8')).toBe('corrupt');expect(encrypted).not.toContain('test-only')})
it('preserves existing encrypted data if a new encryption operation fails',async()=>{await vault.remember(host,{password:'old-test-value'});const before=await readFile(file);failEncrypt=true;await expect(vault.remember(host,{password:'new-test-value'})).rejects.toThrow('本地加密失败');expect(await readFile(file)).toEqual(before);expect((await vault.resolve(host)).password).toBe('old-test-value')})
it('serializes concurrent writes and removes bindings when a credential is deleted',async()=>{const entries=await Promise.all([1,2,3].map(i=>vault.save({username:host.username,kind:'password',name:'password'+i,password:'test'+i})));expect(await vault.list()).toHaveLength(3);await vault.bind(host,entries[0].id);await vault.remove(entries[0].id);expect(await vault.forHost(host)).toBe(null);await expect(vault.resolve(host)).rejects.toThrow('没有可用');expect(await vault.list()).toHaveLength(2)})
it('does not overwrite a shared password when one host remembers a replacement',async()=>{const saved=await vault.remember(host,{password:'original'});const second={...host,id:'host2'};await vault.bind(second,saved.id);const next=await vault.remember(host,{password:'replacement'});expect(next.id).not.toBe(saved.id);expect((await vault.resolve(second)).password).toBe('original')})
it('generates/imports encrypted keys, copies only public material and retains the passphrase internally',async()=>{
 const key=await vault.generate('test-key','test-key-passphrase');expect(key.algorithm).toBe('ssh-ed25519');expect(key.hasPassphrase).toBe(true);expect(await vault.publicKey(key.id)).toMatch(/^ssh-ed25519 /);const target={...host,auth:'key' as const};await vault.bind(target,key.id);const secret=await vault.resolve(target);expect(secret.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');expect(secret.passphrase).toBe('test-key-passphrase');expect(await readFile(file,'utf8')).not.toContain('test-key-passphrase');expect(JSON.stringify(await vault.list())).not.toContain('BEGIN OPENSSH');await vault.save({username:host.username,kind:'key',name:'imported',privateKey:secret.privateKey,passphrase:secret.passphrase});await expect(vault.save({username:host.username,kind:'key',name:'bad',privateKey:secret.privateKey,passphrase:'incorrect'})).rejects.toThrow('私钥解析失败');await expect(vault.bind(host,key.id)).rejects.toThrow('不匹配')
})
it('stores an independent account with an optional name and preserves blank password edits',async()=>{
 const saved=await vault.save({name:'',username:' qa-user ',kind:'password',password:'initial-test-password'})
 expect(saved.name).toBe('');expect(saved.username).toBe('qa-user');expect(saved.hosts).toEqual([])
 await vault.bind(host,saved.id)
 const edited=await vault.update(saved.id,{name:' optional title ',username:'qa-user',password:''})
 expect(edited.id).toBe(saved.id);expect(edited.created).toBe(saved.created);expect(edited.name).toBe('optional title');expect(edited.hosts.map(h=>h.id)).toEqual([host.id]);expect((await vault.resolve(host)).password).toBe('initial-test-password')
 await vault.update(saved.id,{name:'',username:'qa-user'});expect((await vault.resolve(host)).password).toBe('initial-test-password')
 await vault.rename(saved.id,'');expect((await vault.list())[0].name).toBe('')
 const disk=await readFile(file,'utf8');expect(disk).not.toContain('initial-test-password');expect(disk).not.toContain('qa-user')
 expect(JSON.stringify(await vault.list())).not.toContain('initial-test-password')
})
it('validates new and edited accounts and preserves the encrypted file on invalid edits',async()=>{
 const saved=await vault.remember(host,{password:'test-password'}),before=await readFile(file)
 for(const username of [undefined,'','  ','x'.repeat(257)]){
  await expect(vault.save({name:'',username,kind:'password',password:'test'} as any)).rejects.toThrow('账号')
  await expect(vault.update(saved.id,{name:'',username} as any)).rejects.toThrow('账号')
 }
 await expect(vault.update(saved.id,{name:'x'.repeat(121),username:'qa-user'})).rejects.toThrow('120')
 await expect(vault.generate('','', '')).rejects.toThrow('账号')
 expect(await readFile(file)).toEqual(before)
})
it('clears only the edited account bindings and rejects mismatched account reuse',async()=>{
 const saved=await vault.remember(host,{password:'original-test-password'}),second={...host,id:'host2'},other={...host,id:'host3'}
 await vault.bind(second,saved.id);const untouched=await vault.remember(other,{password:'other-test-password'})
 const edited=await vault.update(saved.id,{name:'new account',username:'another-user',password:''})
 expect(edited.hosts).toEqual([]);expect(await vault.forHost(host)).toBe(null);expect(await vault.forHost(second)).toBe(null);expect((await vault.forHost(other))?.id).toBe(untouched.id)
 await expect(vault.bind(host,saved.id)).rejects.toThrow('账号')
 const changed={...host,username:'another-user'};await vault.bind(changed,saved.id);expect((await vault.resolve(changed)).password).toBe('original-test-password')
 expect(await vault.forHost(host)).toBe(null);await expect(vault.resolve(host)).rejects.toThrow('没有可用')
})
it('reads legacy entries without inventing an account and clears their bindings when an account is supplied',async()=>{
 const saved=await vault.remember(host,{password:'legacy-test-password'});await vault.rename(saved.id,'Legacy title')
 const envelope=JSON.parse(await readFile(file,'utf8')),decoded=await provider.decrypt(Buffer.from(envelope.encrypted,'base64')),data=JSON.parse(decoded.result)
 delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const restarted=new Vault(file,provider),legacy=(await restarted.list())[0]
 expect(legacy.name).toBe('Legacy title');expect(legacy.username).toBeUndefined();expect((await restarted.forHost(host))?.id).toBe(saved.id)
 const updated=await restarted.update(saved.id,{name:legacy.name,username:'qa-user'})
 expect(updated.username).toBe('qa-user');expect(updated.name).toBe('Legacy title');expect(updated.hosts).toEqual([]);expect(await restarted.forHost(host)).toBe(null)
})
it('preserves a private key by default and validates retained or replacement passphrases before writing',async()=>{
 const target={...host,auth:'key' as const},saved=await vault.generate('','old-key-passphrase','qa-user');await vault.bind(target,saved.id)
 const initial=await vault.resolve(target),edited=await vault.update(saved.id,{name:'Key title',username:'qa-user',passphrase:''})
 expect(edited.fingerprint).toBe(saved.fingerprint);expect(edited.created).toBe(saved.created);expect(await vault.resolve(target)).toEqual(initial)
 const before=await readFile(file);await expect(vault.update(saved.id,{name:'Wrong phrase',username:'qa-user',passphrase:'incorrect'})).rejects.toThrow('私钥解析失败');expect(await readFile(file)).toEqual(before)
 const replacement=await vault.generate('Replacement','old-key-passphrase','qa-user'),other={...target,id:'key-host2'};await vault.bind(other,replacement.id);const nextKey=await vault.resolve(other)
 const changed=await vault.update(saved.id,{name:'Replacement applied',username:'qa-user',privateKey:nextKey.privateKey,passphrase:''})
 expect(changed.id).toBe(saved.id);expect(changed.fingerprint).toBe(replacement.fingerprint);expect((await vault.resolve(target)).privateKey).toBe(nextKey.privateKey);expect((await vault.resolve(target)).passphrase).toBe('old-key-passphrase')
})
it('keeps credential names when remembering again and preserves data if an edit cannot be encrypted',async()=>{
 const first=await vault.remember(host,{password:'old-test-password'});expect(first.name).toBe('');expect(first.username).toBe('qa-user')
 await vault.rename(first.id,'Chosen title');const second=await vault.remember(host,{password:'new-test-password'});expect(second.name).toBe('Chosen title');expect(second.username).toBe('qa-user');expect(second.id).toBe(first.id)
 const before=await readFile(file);failEncrypt=true;await expect(vault.update(first.id,{name:'Should not persist',username:'qa-user',password:'failed-edit-password'})).rejects.toThrow('加密失败');expect(await readFile(file)).toEqual(before);expect((await vault.resolve(host)).password).toBe('new-test-password')
})
it('resolves a selected credential transiently without changing an existing host binding',async()=>{
 const original=await vault.remember(host,{password:'original-test-password'}),selected=await vault.save({name:'Selected identity',username:host.username,kind:'password',password:'selected-test-password'})
 const before=await readFile(file)
 expect((await vault.resolveCredential(host,selected.id)).password).toBe('selected-test-password')
 expect((await vault.forHost(host))?.id).toBe(original.id)
 expect((await vault.list()).find(entry=>entry.id===selected.id)?.hosts).toEqual([])
 expect(await readFile(file)).toEqual(before)
 await expect(vault.resolveCredential({...host,username:'other-account'},selected.id)).rejects.toThrow('账号')
 await expect(vault.resolveCredential({...host,auth:'key'},selected.id)).rejects.toThrow('类型')
 await expect(vault.resolveCredential(host,'00000000-0000-0000-0000-000000000000')).rejects.toThrow('已不存在')
 available=false;await expect(vault.resolveCredential(host,selected.id)).rejects.toThrow('安全存储不可用')
})
it('allows a selected legacy credential only for its existing matching endpoint binding',async()=>{
 const saved=await vault.remember(host,{password:'legacy-selected-test-password'})
 const envelope=JSON.parse(await readFile(file,'utf8')),decoded=await provider.decrypt(Buffer.from(envelope.encrypted,'base64')),data=JSON.parse(decoded.result)
 delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const restarted=new Vault(file,provider),before=await readFile(file)
 expect((await restarted.resolveCredential(host,saved.id)).password).toBe('legacy-selected-test-password')
 await expect(restarted.resolveCredential({...host,id:'new-host'},saved.id)).rejects.toThrow('补充凭据账号')
 await expect(restarted.resolveCredential({...host,port:2222},saved.id)).rejects.toThrow('补充凭据账号')
 await expect(restarted.resolveCredential({...host,username:'other-account'},saved.id)).rejects.toThrow('补充凭据账号')
 expect(await readFile(file)).toEqual(before)
})
it('legacy backfill saves the new host account and preserves other host password bindings',async()=>{
 const saved=await vault.remember(host,{password:'legacy-new-host-password'})
 const decode=async()=>{const envelope=JSON.parse(await readFile(file,'utf8'));return JSON.parse((await provider.decrypt(Buffer.from(envelope.encrypted,'base64'))).result)}
 const data=await decode();delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const restarted=new Vault(file,provider),target={...host,id:'new-host',address:'192.0.2.30',username:'deploy'},before=await readFile(file)
 expect((await restarted.list())[0].username).toBeUndefined()
 expect((await restarted.forHost(host))?.username).toBeUndefined()
 expect(await restarted.forHost(target)).toBe(null)
 await expect(restarted.resolveCredential(target,saved.id)).rejects.toThrow('补充凭据账号')
 expect(await readFile(file)).toEqual(before)
 await restarted.bind(target,saved.id)
 expect((await restarted.forHost(target))?.id).toBe(saved.id)
 expect((await restarted.resolve(target)).password).toBe('legacy-new-host-password')
 expect((await restarted.resolveCredential(target,saved.id)).password).toBe('legacy-new-host-password')
 expect((await restarted.forHost(host))?.id).toBe(saved.id);expect((await restarted.forHost(host))?.username).toBe('qa-user')
 expect((await restarted.resolve(host)).password).toBe('legacy-new-host-password')
 expect((await restarted.resolveCredential(host,saved.id)).password).toBe('legacy-new-host-password')
 const after=await decode();expect(after.entries).toEqual(data.entries.map((entry:{revision?:number})=>({...entry,revision:(entry.revision??0)+1,username:'deploy'})));expect(after.bindings.find((binding:{hostId:string})=>binding.hostId===host.id)).toEqual(data.bindings[0]);expect(after.bindings).toHaveLength(2)
 expect((await restarted.list())[0].username).toBe('deploy')
 await restarted.bind(host,saved.id);expect((await restarted.list())[0].username).toBe('deploy');expect((await restarted.forHost(host))?.username).toBe('qa-user')
 for(const changed of [{...host,port:2222},{...host,username:'another-account'},{...host,id:'unbound-host'}]){
  expect(await restarted.forHost(changed)).toBe(null)
  await expect(restarted.resolve(changed)).rejects.toThrow('没有可用')
  await expect(restarted.resolveCredential(changed,saved.id)).rejects.toThrow('账号')
  await expect(restarted.bind(changed,saved.id)).rejects.toThrow('账号')
 }
})
it('legacy backfill saves the explicit key account while preserving key material and existing endpoints',async()=>{
 const saved=await vault.generate('Legacy key','test-legacy-passphrase'),original={...host,auth:'key' as const}
 await vault.bind(original,saved.id)
 const decode=async()=>{const envelope=JSON.parse(await readFile(file,'utf8'));return JSON.parse((await provider.decrypt(Buffer.from(envelope.encrypted,'base64'))).result)}
 const data=await decode();delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const before=await readFile(file),target={...original,id:'new-key-host',username:'operator',port:2222}
 expect((await vault.list())[0].username).toBeUndefined();expect(await vault.forHost(target)).toBe(null)
 await expect(vault.bind({...target,auth:'password'},saved.id)).rejects.toThrow('类型')
 expect(await readFile(file)).toEqual(before)
 await vault.bind(target,saved.id)
 expect((await vault.forHost(target))?.id).toBe(saved.id)
 const selected=await vault.resolveCredential(target,saved.id),existing=await vault.resolve(original)
 expect(selected).toEqual(existing);expect(selected.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');expect(selected.passphrase).toBe('test-legacy-passphrase')
 const after=await decode();expect(after.entries).toEqual(data.entries.map((entry:{revision?:number})=>({...entry,revision:(entry.revision??0)+1,username:'operator'})));expect(after.bindings.find((binding:{hostId:string})=>binding.hostId===original.id)).toEqual(data.bindings[0]);expect(after.bindings).toHaveLength(2)
 expect((await vault.list())[0].username).toBe('operator');expect((await vault.forHost(original))?.username).toBe('qa-user');expect((await vault.forHost(target))?.username).toBe('operator')
 expect(await vault.resolveCredential(original,saved.id)).toEqual(existing)
})
it('legacy backfill keeps both the account and binding unchanged on encryption or file write failure',async()=>{
 const saved=await vault.remember(host,{password:'legacy-atomic-password'})
 const envelope=JSON.parse(await readFile(file,'utf8')),data=JSON.parse((await provider.decrypt(Buffer.from(envelope.encrypted,'base64'))).result)
 delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const before=await readFile(file),target={...host,id:'atomic-host',username:'deploy'}
 failEncrypt=true;await expect(vault.bind(target,saved.id)).rejects.toThrow('加密失败');expect(await readFile(file)).toEqual(before)
 failEncrypt=false;await mkdir(file+'.tmp');await expect(vault.bind(target,saved.id)).rejects.toThrow('保存失败');expect(await readFile(file)).toEqual(before)
 expect((await vault.list())[0].username).toBeUndefined();expect(await vault.forHost(target)).toBe(null);expect((await vault.forHost(host))?.username).toBeUndefined();expect((await vault.resolve(host)).password).toBe('legacy-atomic-password')
 await rm(file+'.tmp',{recursive:true});await vault.bind(target,saved.id)
 expect((await vault.list())[0].username).toBe('deploy');expect((await vault.forHost(target))?.id).toBe(saved.id)
})
it('legacy backfill serializes conflicting first saves and never overwrites a complete account',async()=>{
 const saved=await vault.remember(host,{password:'legacy-concurrent-password'})
 const envelope=JSON.parse(await readFile(file,'utf8')),data=JSON.parse((await provider.decrypt(Buffer.from(envelope.encrypted,'base64'))).result)
 delete data.entries[0].username
 await writeFile(file,JSON.stringify({version:1,encrypted:(await provider.encrypt(JSON.stringify(data))).toString('base64')}))
 const first={...host,id:'first-new-host',username:'alice'},second={...host,id:'second-new-host',username:'bob'}
 const results=await Promise.allSettled([vault.bind(first,saved.id),vault.bind(second,saved.id)])
 expect(results[0].status).toBe('fulfilled');expect(results[1].status).toBe('rejected');expect(results[1].status==='rejected'&&results[1].reason.message).toContain('账号')
 expect((await vault.list())[0].username).toBe('alice');expect((await vault.forHost(first))?.username).toBe('alice');expect(await vault.forHost(second)).toBe(null)
 expect((await vault.forHost(host))?.username).toBe('qa-user');expect((await vault.resolveCredential(host,saved.id)).password).toBe('legacy-concurrent-password')
 const next={...first,id:'next-new-host'};await vault.bind(next,saved.id);expect((await vault.forHost(next))?.id).toBe(saved.id)
 await vault.bind(host,saved.id);expect((await vault.list())[0].username).toBe('alice')
 const before=await readFile(file);await expect(vault.bind({...first,username:'charlie'},saved.id)).rejects.toThrow('账号');expect(await readFile(file)).toEqual(before);expect((await vault.list())[0].username).toBe('alice')
})

it('preserves legacy SSH bindings and isolates RDP protocol and domain bindings',async()=>{
 await vault.remember(host,{password:'ssh-fixture'})
 expect((await vault.resolve({...host,protocol:'ssh'})).password).toBe('ssh-fixture')
 const rdp={...host,protocol:'rdp' as const,domain:'LAB'}
 expect(await vault.forHost(rdp)).toBeNull()
 await expect(vault.resolve(rdp)).rejects.toThrow('没有可用')
 const saved=await vault.remember(rdp,{password:'rdp-fixture'})
 expect((await vault.resolve(rdp)).password).toBe('rdp-fixture')
 expect(await vault.forHost({...rdp,domain:'OTHER'})).toBeNull()
 expect(await vault.forHost(host)).toBeNull()
 const reopened=new Vault(file,provider)
 expect((await reopened.resolve(rdp)).password).toBe('rdp-fixture')
 const second={...rdp,id:'rdp-copy'}
 await reopened.bind(second,saved.id)
 expect((await reopened.resolve(second)).password).toBe('rdp-fixture')
 expect(await readFile(file,'utf8')).not.toContain('rdp-fixture')
})

it('reuses identical accounts and passwords across saved and remembered SSH/RDP hosts',async()=>{
 const saved=await vault.save({name:'Shared',username:host.username,kind:'password',password:'same-secret'})
 const again=await vault.save({name:'Another name',username:host.username,kind:'password',password:'same-secret'})
 expect(again.id).toBe(saved.id);expect(again.name).toBe('Shared')
 const second={...host,id:'rdp-host',protocol:'rdp' as const,port:3389}
 expect((await vault.remember(host,{password:'same-secret'})).id).toBe(saved.id)
 expect((await vault.remember(second,{password:'same-secret'})).id).toBe(saved.id)
 expect((await vault.list()).length).toBe(1)
 expect((await vault.resolve(second)).password).toBe('same-secret')
 expect((await vault.save({name:'',username:'other',kind:'password',password:'same-secret'})).id).not.toBe(saved.id)
 expect((await vault.remember(host,{password:'changed-secret'})).id).not.toBe(saved.id)
 expect((await vault.resolve(second)).password).toBe('same-secret')
})

it('rejects conflicting duplicate names without changing secrets, including edits and generated keys',async()=>{
 const saved=await vault.save({name:'Shared name',username:host.username,kind:'password',password:'first-secret'})
 const same=await vault.save({name:' Shared name ',username:host.username,kind:'password',password:'first-secret'})
 expect(same.id).toBe(saved.id)
 await expect(vault.save({name:'Shared name',username:host.username,kind:'password',password:'different-secret'})).rejects.toThrow('名称已存在')
 await expect(vault.generate('Shared name','')).rejects.toThrow('名称已存在')
 const other=await vault.save({name:'Other',username:host.username,kind:'password',password:'other-secret'})
 await expect(vault.rename(other.id,'Shared name')).rejects.toThrow('名称已存在')
 await expect(vault.update(other.id,{name:'Shared name',username:host.username})).rejects.toThrow('名称已存在')
 expect((await vault.list()).length).toBe(2)
 await vault.bind(host,saved.id)
 expect((await vault.resolve(host)).password).toBe('first-secret')
})

it('rejects multiple software keys and uses only the primary in older workspaces',async()=>{
 const target={...host,auth:'key' as const}
 const [a,b,c]=await Promise.all(['first','second','third'].map(name=>vault.generate(name,'',host.username)))
 const unrelated=await vault.generate('other','','another')
 const password=await vault.save({name:'pwd',kind:'password',username:host.username,password:'test'})
 for(const invalid of [a.id,unrelated.id,password.id,'missing','fido:'+'b'.repeat(64)]){
  await expect(vault.bind(target,a.id,null,[invalid])).rejects.toThrow('登录钥匙无效')
 }
 await expect(vault.bind(host,password.id,null,[a.id])).rejects.toThrow('登录钥匙无效')
 await expect(vault.bind(target,a.id,null,[b.id,c.id])).rejects.toThrow('只有 YubiKey')
 await vault.bind(target,a.id,null,[])
 const envelope=JSON.parse(await readFile(file,'utf8'))
 const data=JSON.parse((await provider.decrypt(Buffer.from(envelope.encrypted,'base64'))).result)
 data.bindings[0].alternates=[b.id,c.id]
 envelope.encrypted=(await provider.encrypt(JSON.stringify(data))).toString('base64')
 await writeFile(file,JSON.stringify(envelope))
 const restart=new Vault(file,provider)
 expect(await restart.forHost(target)).toMatchObject({id:a.id,alternates:[]})
 expect((await restart.list()).find(item=>item.id===b.id)?.hosts).toEqual([])
 const resolved=await restart.resolve(target)
 expect(resolved).not.toHaveProperty('otherKeys')
 expect(await restart.resolveCredential(target,a.id)).toEqual(resolved)
 await expect(restart.bind(target,a.id,[a.id,b.id],[])).rejects.toThrow('已更改')
 await restart.bind(host,password.id,[a.id])
 expect((await restart.list()).map(item=>item.id)).toEqual(expect.arrayContaining([a.id,b.id,c.id]))
 expect((await restart.resolve(host)).password).toBe('test')
 expect(await restart.forHost(target)).toBeNull()
})
