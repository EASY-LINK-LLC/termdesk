import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { manageFido, matchFido, signFido, waitForFido } from '../src/main/fido'

const { launch, exists } = vi.hoisted(() => ({ launch: vi.fn(), exists: vi.fn() }))
vi.mock('electron', () => ({ app: { isPackaged: true } }))
vi.mock('node:child_process', () => ({ execFile: launch }))
vi.mock('node:fs', () => ({ existsSync: exists }))

const original = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  launch.mockReset()
  exists.mockReset().mockReturnValue(true)
})
afterEach(() => Object.defineProperty(process, 'platform', original))

const root = 'fixture'
const entry = { id: 'example', application: 'ssh:example', name: 'dev', username: 'dev', handle: 'QQ==', publicKey: 'test' }
function child(replies: object[], error = false) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const packets: Record<string, unknown>[] = []
  launch.mockImplementationOnce((_exe, _args, {signal}, finish) => {
    signal.addEventListener('abort', () => finish(new Error('cancel'), '', ''))
    stdin.on('data', buf => {
      packets.push(JSON.parse(buf.toString()))
      const reply = replies.shift()
      if (!reply) return
      queueMicrotask(() => {
        if ('serials' in reply) stdout.write(JSON.stringify(reply)+'\n')
        else {
          stderr.end('touch\n')
          stdout.end(JSON.stringify(reply))
          finish(error?new Error('service'):null,JSON.stringify(reply),'')
        }
      })
    })
    return { stdin, stdout, stderr }
  })
  return packets
}

it('uses the ordinary service client for detection, selection and signing without elevation arguments', async () => {
  const signal = new AbortController().signal
  child([{result:{deviceReady:true}}])
  await waitForFido(root,'runtime',signal)
  child([{result:{matched:entry.id}}])
  expect(await matchFido([entry],undefined,root,'runtime',signal)).toBe(entry)
  const touch = vi.fn()
  const frames = child([{result:{signature:Buffer.alloc(64).toString('base64')}}])
  expect(await signFido(entry,'fixture-pin','challenge',root,'runtime',signal,touch)).toHaveLength(64)
  expect(touch).toHaveBeenCalledOnce()
  expect(frames).toMatchObject([{action:'sign',pin:'fixture-pin'}])
  expect(launch).toHaveBeenCalledTimes(3)
  expect(exists.mock.calls.some(([path]) => path.endsWith('python.exe'))).toBe(false)
  for(const [file,args,options] of launch.mock.calls) {
    expect(file).toBe(join(root,'termdesk-yubikey.exe'))
    expect(args).toEqual(['--client'])
    expect(options).toMatchObject({windowsHide:true,signal})
  }
})

it('keeps the selected serial and PIN on the same private connection', async () => {
  const frames = child([{serials:[10,20]},{result:{entries:[],used:0,limit:99}}])
  const result = await manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),(keys,submit)=>{
    expect(keys).toEqual([10,20])
    submit({action:'read',serial:20,pin:'fixture-pin'})
  })
  expect(result.used).toBe(0)
  expect(frames).toEqual([{action:'read'},{action:'read',serial:20,pin:'fixture-pin'}])
  expect(launch).toHaveBeenCalledOnce()
})

it('does not retry signing or start a privileged application if the service fails', async () => {
  child([{}],true)
  await expect(signFido(entry,undefined,'challenge',root,'runtime',new AbortController().signal,vi.fn())).rejects.toThrow('服务连接失败')
  expect(launch).toHaveBeenCalledOnce()
})

it('rejects cancellation and releases the hardware slot', async () => {
  const c = new AbortController()
  child([])
  const pending = waitForFido(root,'runtime',c.signal)
  c.abort()
  await expect(pending).rejects.toThrow('取消')
  child([{result:{deviceReady:true}}])
  await waitForFido(root,'runtime',new AbortController().signal)
})

it('never falls back to a direct Python process if the installed client is missing', async () => {
  exists.mockImplementation((path: string) => !path.endsWith('termdesk-yubikey.exe'))
  await expect(waitForFido(root, 'runtime', new AbortController().signal)).rejects.toThrow('内置 FIDO2 运行组件缺失')
  expect(launch).not.toHaveBeenCalled()
})

it('sends the original create action and user fields only after device selection', async () => {
  const frames = child([{serials: [22]}, {result: {entries: [], used: 1, limit: 99}}])
  const selected = {action: 'create', serial: 22, pin: 'fixture-pin', name: '测试', username: 'dev'} as const
  await manageFido('create', root, 'runtime', new AbortController().signal, vi.fn(), vi.fn(), (_, submit) => {
    expect(() => submit({action: 'read', serial: 22, pin: 'fixture-pin'})).toThrow('操作已改变')
    submit(selected)
  })
  expect(frames).toEqual([{action: 'create'}, selected])
  expect(launch).toHaveBeenCalledOnce()
})

function publicFixture(app='ssh:fixture') {
  const kind='sk-ssh-ed25519@openssh.com'
  const fields=[Buffer.from(kind),Buffer.alloc(32,7),Buffer.from(app)]
  return kind+' '+Buffer.concat(fields.flatMap(field=>{
    const size=Buffer.alloc(4)
    size.writeUInt32BE(field.length)
    return [size,field]
  })).toString('base64')
}

it('accepts remote public previews only for read and never prompts for a remote PIN',async()=>{
  const key=publicFixture(), pin=vi.fn()
  const frames=child([{result:{remoteKeys:[key]}}])
  const result=await manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)
  expect(result).toEqual({remoteKeys:[{application:'ssh:fixture',fingerprint:expect.stringMatching(/^SHA256:/),publicKey:key}]})
  expect(frames).toEqual([{action:'read'}])
  expect(pin).not.toHaveBeenCalled()
  child([{result:{remoteKeys:[key]}}])
  await expect(manageFido('create',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)).rejects.toThrow('公钥列表无效')
  child([{error:'rdp-local-only'}])
  await expect(waitForFido(root,'runtime',new AbortController().signal)).rejects.toThrow('仅支持接收 SSH 公钥')
  child([{error:'rdp-public-unavailable'}])
  await expect(manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)).rejects.toThrow('公钥通道')
  child([{error:'rdp-public-cancelled'}])
  await expect(manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)).rejects.toThrow('Mac 已取消')
  expect(pin).not.toHaveBeenCalled()
})

it('only exports SSH public material and rejects malformed or unrelated payloads',async()=>{
  const {outgoingPublicKeys,publicKeyPreview}=await import('../src/main/rdpPublicKeys')
  const key=publicFixture()
  const keys=outgoingPublicKeys([{...entry,publicKey:key},{...entry,application:'example.com',publicKey:'ignored'}])
  expect(keys.map(k=>k.publicKey)).toEqual([key])
  expect(Object.keys(keys[0]).sort()).toEqual(['application','fingerprint','publicKey'])
  for(const value of [key+' extra',key+'\n',key+'AA',entry,publicFixture('example.org'),publicFixture('ssh:bad\nline'),key.replace('ed25519','rsa')])
    expect(()=>publicKeyPreview(value)).toThrow()
})

it('keeps a saved RDP login public-only and rejects route changes or local device fields',async()=>{
 const {remoteCredential,parseFidoCredentials,rememberFidoCredentials}=await import('../src/main/fidoCredentials')
 const key=publicFixture()
 const first=remoteCredential(key,'fixture','mac')
 const second=remoteCredential(key,'fixture','smartcard')
 let document:string|undefined
 const store={read:()=>document,write:(_name:string,value:string)=>{document=value}}
 rememberFidoCredentials(store,[first,second])
 rememberFidoCredentials(store,[first])
 const saved=parseFidoCredentials(document!)
 expect(saved).toEqual([first,second])
 expect(first.id).not.toBe(second.id)
 expect(document).not.toMatch(/handle|deviceSerial|pin/i)
 for(const change of [{remote:'smartcard'},{handle:'AA=='},{deviceSerial:123},{username:'other'}])
  expect(()=>parseFidoCredentials(JSON.stringify({version:1,entries:[{...first,...change}]}))).toThrow()
})

it('requires a local PIN plus verified touch for the Mac approval operation',async()=>{
 Object.defineProperty(process,'platform',{value:'darwin'})
 const {approveMacLogin}=await import('../src/main/fido')
 for(const flags of [1,5]){
  const frames=child([{serials:[17]},{result:{signature:Buffer.alloc(69,flags).toString('base64')}}])
  const result=approveMacLogin(publicFixture(),'fixture',root,'runtime',new AbortController().signal,vi.fn(),
    (serials,submit)=>submit({action:'read',serial:serials[0],pin:'test-only'}))
  if(flags===1)await expect(result).rejects.toThrow('验证')
  else expect((await result).length).toBe(69)
  expect(frames[0]).toEqual({action:'login',publicKey:publicFixture(),challenge:'fixture'})
  expect(frames[1]).toEqual({action:'read',serial:17,pin:'test-only'})
 }
})

it.each(['mac','smartcard'] as const)('routes %s login without collecting a Windows PIN or changing routes',async route=>{
 const {utils}=await import('ssh2')
 const {windowsLogin}=await import('../src/main/fido')
 const {verifyLogin}=await import('../src/main/rdpLogin')
 const host=utils.parseKey(utils.generateKeyPairSync('ed25519').private)
 if(host instanceof Error)throw host
 const session=Buffer.alloc(32,9)
 const proof=host.sign(session)
 if(proof instanceof Error)throw proof
 const request={route,address:'fixture.invalid',username:'user',port:22,mode:'sftp' as const,
  publicKey:publicFixture(),session:session.toString('base64'),hostKey:host.getPublicSSH().toString('base64'),
  signature:proof.toString('base64'),algorithm:host.type}
 const {data}=verifyLogin(request,{})
 const signal=new AbortController().signal
 await expect(windowsLogin(request,Buffer.alloc(1),route,root,'runtime',signal)).rejects.toThrow('会话不匹配')
 expect(launch).not.toHaveBeenCalled()
 const signature=Buffer.alloc(69,route==='mac'?5:1)
 const frames=child([{result:route==='mac'?{signature:signature.toString('base64')}:{cardId:'QQ=='}}])
 const card=route==='smartcard'?child([{result:{signature:signature.toString('base64')}}]):[]
 expect(await windowsLogin(request,data,route,root,'runtime',signal)).toEqual(signature)
 expect(launch.mock.calls[0][1]).toEqual(['--rdp-login'])
 expect(frames).toEqual([{payload:Buffer.from(JSON.stringify(request)).toString('base64')}])
 expect(launch).toHaveBeenCalledTimes(route==='mac'?1:2)
 if(route==='smartcard'){
  expect(launch.mock.calls[1][1]).toContain('--rdp-touch')
  expect(card[0]).not.toHaveProperty('pin')
  expect(card[0].action).toBe('card-login')
 }
})
