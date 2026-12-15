import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentStore } from '../src/main/workspaceDatabase'
import type { RdpRuntime } from '../src/main/rdp'
import type { Vault } from '../src/main/vault'
import { RdpKeySessions } from '../src/main/rdpKeySessions'
import { gatewayIdentity, gatewayTunnel, directPortBlocked, readGatewayFingerprint } from '../src/main/rdpGateway'
import { suggestGatewayPort,validKeyProfile } from '../src/shared/rdpKeys'
import type { Host } from '../src/shared/model'

vi.mock('electron',()=>({app:{getAppPath:()=>process.cwd(),getPath:()=>tmpdir()},dialog:{}}))
vi.mock('../src/main/rdpGateway',async original=>({
  ...await original<typeof import('../src/main/rdpGateway')>(),gatewayTunnel:vi.fn(),directPortBlocked:vi.fn(),readGatewayFingerprint:vi.fn()
}))
const host:Host={protocol:'rdp',id:'server',name:'server',address:'server.test',port:3389,username:'Administrator',auth:'password',favorite:false,note:'',tags:[],group:''}
const key='1'.repeat(8)+'-0000-4000-8000-'+ '2'.repeat(12)
const fingerprint='SHA256:'+'A'.repeat(43)
function fixture(savedFingerprint:string|null=fingerprint){
 let data=JSON.stringify({[gatewayIdentity(host.address,host.port,host.username)]:{port:3390,ids:[key],fingerprint:savedFingerprint??undefined}})
 const store:DocumentStore={read:()=>data,write:(_,value)=>{data=value}}
 const vault={rdpGatewayKeys:vi.fn(async()=>[{publicKey:'public',privateKey:'private'}])}
 const confirm=vi.fn(async(_host:string,_port:number,_new:string,_old?:string)=>true)
 vi.mocked(readGatewayFingerprint).mockResolvedValue(fingerprint)
 const access=new RdpKeySessions(store,vault as unknown as Vault,{} as Electron.BrowserWindow,()=>{throw Error('unexpected hardware')},confirm)
 let connected=true,count=0
 const invoke=vi.fn((method:string)=>method==='connected'?connected:{id:'session'+ ++count})
 const runtime={invoke} as unknown as RdpRuntime
 const tunnel={port:40123,gatewayPort:3390,configure:vi.fn(async()=>{}),confirmPort:vi.fn(async()=>{}),policy:vi.fn(async(_restrict:boolean)=>true),close:vi.fn()}
 vi.mocked(gatewayTunnel).mockResolvedValue(tunnel)
 return {runtime,access,invoke,tunnel,confirm,vault,setConnected:(value:boolean)=>{connected=value}}
}
describe('RDP key session controls',()=>{
 beforeEach(()=>vi.clearAllMocks())
 it.each([null, 'SHA256:'+'B'.repeat(43)])('confirms first or changed identity (%s) and reuses the accepted pin',async previous=>{
  const {runtime,access,confirm}=fixture(previous)
  const connect=()=>access.connect(runtime,host,{},{id:key},()=>{})
  await connect()
  expect(confirm).toHaveBeenCalledWith(host.address,3390,fingerprint,previous??undefined)
  expect(vi.mocked(gatewayTunnel).mock.calls[0][2]).toBe(fingerprint)
  expect(access.profile(host)?.fingerprint).toBe(fingerprint)
  await connect()
  expect(confirm).toHaveBeenCalledTimes(1)
 })
 it('keeps the previous pin and sends no credentials after cancellation',async()=>{
  const {runtime,access,confirm,vault}=fixture()
  vi.mocked(readGatewayFingerprint).mockResolvedValue('SHA256:'+'B'.repeat(43))
  confirm.mockResolvedValue(false)
  await expect(access.connect(runtime,host,{},{id:key},()=>{})).rejects.toThrow('已取消信任网关')
  expect(access.profile(host)?.fingerprint).toBe(fingerprint)
  expect(vault.rdpGatewayKeys).not.toHaveBeenCalled()
  expect(gatewayTunnel).not.toHaveBeenCalled()
 })
 it('does not replace a pin if the gateway changes again before authentication',async()=>{
  const {runtime,access}=fixture()
  vi.mocked(readGatewayFingerprint).mockResolvedValue('SHA256:'+'B'.repeat(43))
  vi.mocked(gatewayTunnel).mockRejectedValueOnce(new Error('网关指纹不匹配，连接已取消'))
  await expect(access.connect(runtime,host,{},{id:key},()=>{})).rejects.toThrow('指纹不匹配')
  expect(access.profile(host)?.fingerprint).toBe(fingerprint)
 })
 it('allows multiple mixed key references and rejects duplicate or empty grants',()=>{
  expect(validKeyProfile({port:3390,ids:[key,'fido:'+'a'.repeat(64)]})).toBe(true)
  expect(validKeyProfile({port:3390,ids:[key,key]})).toBe(false)
  expect(validKeyProfile({port:3390,ids:[]})).toBe(false)
 })
 it('rejects close-password in a password session even when keys have already been configured',async()=>{
  const {runtime,access,tunnel}=fixture()
  const {id}=await access.connect(runtime,host,{},undefined,()=>{})
  expect(await access.status(runtime,id,()=>{})).toMatchObject({keyed:false,closed:false,port:3389})
  await expect(access.restrict(runtime,id,()=>{})).rejects.toThrow('请先使用所选密钥')
  expect(tunnel.policy).not.toHaveBeenCalled()
 })
 it('offers an installer containing the selected public key to the password session and keeps direct access enabled',async()=>{
  const {runtime,access,tunnel,invoke}=fixture()
  const {id}=await access.connect(runtime,host,{},undefined,()=>{})
  await access.setup(runtime,id,3390,[key],'send',false,()=>{})
  const drop=vi.mocked(runtime.invoke).mock.calls.find(([op])=>op==='send-local-files')
  expect(drop?.[1]).toMatchObject({id})
  const path=(drop?.[1] as {paths:string[]}).paths[0]
  try {
   const contents=await readFile(path,'utf8')
   expect(contents).toContain(Buffer.from('["public"]').toString('base64'))
   expect(contents).toContain('$gatewayPort = 3390')
   expect(contents).not.toContain('__GATEWAY_BINARY__')
   expect(await stat(path).then(s=>s.size)).toBeGreaterThan(1000000)
   expect(access.profile(host)).toEqual({port:3390,ids:[key],fingerprint,closeAfterLogin:false})
   expect(invoke).toHaveBeenCalledWith('connected',id)
   expect(tunnel.policy).not.toHaveBeenCalled()
  }finally{access.end(id)}
 })
 it('suggests a different high port including for an existing high RDP port',()=>{
  for(const current of [3389,20000,22289,49151]) {
   const next=suggestGatewayPort(current)
   expect(next).toBeGreaterThanOrEqual(20000);expect(next).toBeLessThanOrEqual(49151);expect(next).not.toBe(current)
  }
 })
 it('defers password restriction until the selected port has a native key login, and preserves existing keys',async()=>{
  const {runtime,access,tunnel,setConnected}=fixture()
  const {id}=await access.connect(runtime,host,{},{id:key},()=>{})
  const backup='fido:'+'b'.repeat(64)
  await access.setup(runtime,id,22289,[backup],'apply',true,()=>{})
  expect(tunnel.configure).toHaveBeenCalledWith(22289,['public'])
  expect(access.profile(host)).toMatchObject({port:22289,previousPort:3390,ids:[key,backup],closeAfterLogin:true})
  await access.status(runtime,id,()=>{})
  expect(tunnel.policy).not.toHaveBeenCalledWith(true)
  const second={...tunnel,gatewayPort:22289}
  vi.mocked(gatewayTunnel).mockResolvedValue(second)
  const next=await access.connect(runtime,host,{},{id:backup},()=>{})
  setConnected(false)
  await expect(access.status(runtime,next.id,()=>{})).rejects.toThrow('请先连接')
  expect(access.profile(host)?.lastLoginKey).not.toBe(backup)
  expect(tunnel.confirmPort).not.toHaveBeenCalled()
  setConnected(true)
  vi.mocked(directPortBlocked).mockResolvedValue(true)
  expect(await access.status(runtime,next.id,()=>{})).toMatchObject({closed:true,port:22289,error:''})
  expect(tunnel.confirmPort).toHaveBeenCalledTimes(1)
  expect(access.profile(host)?.previousPort).toBeUndefined()
  expect(access.profile(host)?.closeAfterLogin).toBe(false)
  expect(access.profile(host)?.lastLoginKey).toBe(backup)
  await access.status(runtime,next.id,()=>{})
  expect(tunnel.policy.mock.calls.filter(args=>args[0]===true)).toHaveLength(1)
 })
 it('requires a pinned and authorized key, successful native login, firewall result and a blocked external port',async()=>{
  const {runtime,access,tunnel,setConnected}=fixture()
  await expect(access.connect(runtime,host,{},{id:'unselected'},()=>{})).rejects.toThrow('已配置')
  expect(gatewayTunnel).not.toHaveBeenCalled()
  const {id}=await access.connect(runtime,host,{},{id:key},()=>{})
  setConnected(false)
  await expect(access.restrict(runtime,id,()=>{})).rejects.toThrow('请先连接')
  expect(tunnel.policy).not.toHaveBeenCalled()
  setConnected(true)
  await expect(access.setup(runtime,id,3391,[key],'send',false,()=>{})).rejects.toThrow('通过当前安全端口连接')
  vi.mocked(directPortBlocked).mockResolvedValue(false)
  await expect(access.restrict(runtime,id,()=>{})).rejects.toThrow('未能确认')
  vi.mocked(directPortBlocked).mockResolvedValue(true)
  await access.restrict(runtime,id,()=>{})
  expect(await access.status(runtime,id,()=>{})).toMatchObject({keyed:true,closed:true,port:3390})
  access.end(id)
  expect(tunnel.close).toHaveBeenCalledTimes(1)
  await expect(access.restrict(runtime,id,()=>{})).rejects.toThrow('请先连接')
 })
})
