import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { fidoMode, manageFido, matchFido, signCard, signFido, waitForFido } from '../src/main/fido'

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
        if ('serials' in reply || 'devices' in reply || 'matchedIndex' in reply) stdout.write(JSON.stringify(reply)+'\n')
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

it('confirms setup before accepting identity fields and never repeats the PIN in step two', async () => {
  const empty = {serial:22, pinSet:false, minimum:6}
  const existing = {serial:33, pinSet:true, minimum:4}
  const frames = child([{devices:[empty, existing]}, {devices:[{...empty,pinSet:true,ready:true}, existing]},
    {result:{entries:[],used:1,limit:99}}])
  const setup = {action:'create',serial:22,step:'setup',newPin:'fixture'} as const
  const finish = {action:'create',serial:22,step:'continue',name:'',username:'dev'} as const
  await manageFido('create',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),(keys,submit,devices)=>{
    expect(keys).toEqual([22,33])
    if(!devices![0].ready){
      expect(()=>submit(finish)).toThrow()
      expect(()=>submit({...setup,serial:33})).toThrow()
      expect(()=>submit({...setup,newPin:'short'})).toThrow()
      submit(setup)
      expect(()=>submit(setup)).toThrow()
    }else{
      expect(()=>submit({...finish,serial:33})).toThrow()
      const extra = {...finish,pin:'ignored'}
      submit(extra)
    }
  })
  expect(frames).toEqual([{action:'create'},setup,finish])
  expect(launch).toHaveBeenCalledOnce()
})

it('discards the setup state before switching to another device', async () => {
  const empty = {serial:22, pinSet:false, minimum:4}
  const existing = {serial:33, pinSet:true, minimum:4}
  const configured = {...empty,pinSet:true}
  const frames = child([{devices:[empty,existing]},{devices:[{...configured,ready:true},existing]},
    {devices:[configured,existing]}, {result:{entries:[],used:1,limit:99}}])
  await manageFido('create',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),(_,submit,devices)=>{
    if(!devices![0].pinSet)return submit({action:'create',serial:22,step:'setup',newPin:'fixture'})
    if(devices![0].ready)return submit({action:'create',serial:22,step:'discard'})
    expect(()=>submit({action:'create',serial:22,step:'continue',username:'dev',name:''})).toThrow()
    submit({action:'create',serial:33,pin:'other',username:'dev',name:''})
  })
  expect(frames[2]).toEqual({action:'create',serial:22,step:'discard'})
  expect(frames[3]).toMatchObject({serial:33,pin:'other'})
})

it('only permits initial PIN setup during creation on an unconfigured key', async () => {
  const signal=new AbortController().signal
  expect(()=>manageFido('pin' as never,root,'runtime',signal,vi.fn(),vi.fn(),vi.fn())).toThrow()
  expect(()=>manageFido('create',root,'runtime',signal,vi.fn(),vi.fn(),vi.fn(),'client')).toThrow()
  expect(launch).not.toHaveBeenCalled()
  const existing={action:'create',serial:10,pin:'fixture',username:'dev',name:''} as const
  const frames=child([{devices:[{serial:10,pinSet:true,minimum:4}]},{result:{entries:[],used:1,limit:99}}])
  await manageFido('create',root,'runtime',signal,vi.fn(),vi.fn(),(_,submit)=>{
    expect(()=>submit({action:'create',serial:10,step:'setup',newPin:'fixture'})).toThrow()
    expect(()=>submit({...existing,step:'change',newPin:'other'} as never)).toThrow()
    submit(existing)
  })
  expect(frames).toEqual([{action:'create'},existing])
  child([{serials:[10]}, {result:{entries:[],used:0,limit:99}}])
  await manageFido('read',root,'runtime',signal,vi.fn(),vi.fn(),(_,submit)=>{
    expect(()=>submit({action:'create',serial:10,step:'setup',newPin:'fixture'})).toThrow()
    const read={action:'read',serial:10,pin:'fixture'} as const
    const invalid={...read,step:'setup',newPin:'fixture'} as unknown as typeof read
    expect(()=>submit(invalid)).toThrow()
    submit(read)
  })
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
  await expect(waitForFido(root,'runtime',new AbortController().signal)).rejects.toThrow('开启智能卡共享')
  child([{error:'rdp-public-unavailable'}])
  await expect(manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)).rejects.toThrow('公钥通道')
  child([{error:'rdp-public-cancelled'}])
  await expect(manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),pin)).rejects.toThrow('客户端已取消')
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

it('uses Mac references locally, asks for a PIN only on demand and requires UV after asking',async()=>{
 Object.defineProperty(process,'platform',{value:'darwin'})
 const {approveMacLogin}=await import('../src/main/fido')
 const ref={...entry,publicKey:publicFixture(),deviceSerial:17}
 const signal=new AbortController().signal
 const remember=vi.fn()
 const prompt=vi.fn((_keys:number[],submit:import('../src/main/fido').SubmitFidoPin)=>submit({action:'read',serial:17,pin:'test-only'}))
 const sign=()=>approveMacLogin(ref.publicKey,'fixture',root,'runtime',signal,vi.fn(),prompt,undefined,{references:[ref],remember})
 const response=(flags:number)=>({result:{signature:Buffer.alloc(69,flags).toString('base64'),reference:ref}})
 const frames=child([response(1)])
 expect(await sign()).toEqual(Buffer.alloc(69,1))
 expect(frames).toHaveLength(1)
 expect(frames[0]).toMatchObject({action:'login',references:[{handle:ref.handle,publicKey:ref.publicKey}]})
 expect(prompt).not.toHaveBeenCalled()
 expect(remember).not.toHaveBeenCalled()
 child([response(0)])
 await expect(sign()).rejects.toThrow('验证')
 child([{serials:[17]},response(1)])
 await expect(sign()).rejects.toThrow('验证')
 expect(remember).not.toHaveBeenCalled()
 child([{serials:[17]},response(5)])
 expect(await sign()).toEqual(Buffer.alloc(69,5))
 expect(remember).toHaveBeenCalledWith(ref)
})

it('can still submit a PIN when the matched backup requests UV after server acceptance',async()=>{
 Object.defineProperty(process,'platform',{value:'darwin'})
 const {approveMacLogin}=await import('../src/main/fido')
 const candidates=['master','standby'].map(v=>({publicKey:publicFixture('ssh:'+v),challenge:v}))
 const frames=child([{matchedIndex:1},{serials:[17]},{result:{signature:Buffer.alloc(69,5).toString('base64')}}])
 const matched=vi.fn(async()=>{})
 const result=await approveMacLogin('','',root,'runtime',new AbortController().signal,vi.fn(),
  (_,submit)=>submit({action:'read',serial:17,pin:'test-only'}),{candidates,matched},{references:[entry],remember:vi.fn()})
 expect(result).toEqual(Buffer.alloc(69,5))
 expect(matched).toHaveBeenCalledExactlyOnceWith(1)
 expect(frames.slice(1)).toEqual([{ready:true},{action:'read',serial:17,pin:'test-only'}])
})

function loginFixture(route:'mac'|'smartcard',utils:typeof import('ssh2').utils){
 const host=utils.parseKey(utils.generateKeyPairSync('ed25519').private)
 if(host instanceof Error)throw host
 const session=Buffer.alloc(32,9)
 const proof=host.sign(session)
 if(proof instanceof Error)throw proof
 return {route,address:'fixture.invalid',username:'user',port:22,mode:'sftp' as const,
  publicKey:publicFixture(),session:session.toString('base64'),hostKey:host.getPublicSSH().toString('base64'),
  signature:proof.toString('base64'),algorithm:host.type}
}

it('limits touch-only responses to a first Mac login and binds the one PIN retry to its session',async()=>{
 const {utils}=await import('ssh2')
 const {RdpElevation,loginPayload,pinRetryPayload,verifyLogin}=await import('../src/main/rdpLogin')
 const {windowsLogin,windowsElevation}=await import('../src/main/fido')
 const {sudoNamespace,sudoSigningData}=await import('../src/main/sudoAgent')
 const login={...loginFixture('mac',utils),mode:'terminal' as const}
 const {data}=verifyLogin(login,{})
 const approvals=new RdpElevation(),scope={}
 expect(approvals.resolve(scope,loginPayload(login),{}).touchFirst).toBe(true)
 expect(approvals.resolve(scope,Buffer.from(JSON.stringify(login)).toString('base64'),{}).touchFirst).toBe(false)
 expect(()=>approvals.resolve(scope,pinRetryPayload(login.session),{})).toThrow()
 const signal=new AbortController().signal
 const touch={result:{touchSignature:Buffer.alloc(69,1).toString('base64')}}
 const run=(retry=false)=>windowsLogin(login,data,'mac',root,'runtime',signal,retry)
 child([touch])
 expect(await run()).toEqual(Buffer.alloc(69,1))
 child([{result:{signature:touch.result.touchSignature}}])
 await expect(run()).rejects.toThrow('验证')
 child([touch])
 await expect(run(true)).rejects.toThrow()
 const packets=child([{result:{signature:Buffer.alloc(69,5).toString('base64')}}])
 expect(await run(true)).toEqual(Buffer.alloc(69,5))
 expect(packets).toEqual([{payload:pinRetryPayload(login.session)}])
 const ns=sudoNamespace(Buffer.from(login.hostKey,'base64'),login.username)
 child([touch])
 await expect(windowsElevation(login,sudoSigningData(ns,Buffer.alloc(64)),root,'runtime',signal)).rejects.toThrow()
})

it('binds every elevation to its RDP desktop, SSH terminal, account, key and fresh challenge',async()=>{
 const {utils}=await import('ssh2')
 const {RdpElevation,elevationPayload}=await import('../src/main/rdpLogin')
 const {sudoNamespace,sudoSigningData}=await import('../src/main/sudoAgent')
 const {windowsElevation}=await import('../src/main/fido')
 const login={...loginFixture('mac',utils),mode:'terminal' as const}
 const host=Buffer.from(login.hostKey,'base64')
 const ns=sudoNamespace(host,login.username)
 const digest=Buffer.alloc(64,7)
 const data=sudoSigningData(ns,digest)
 const approvals=new RdpElevation(),scope={}
 const payload=elevationPayload(login,data)
 const send=(fields:object)=>Buffer.from(JSON.stringify({session:login.session,purpose:'sudo',digest:digest.toString('base64'),...fields})).toString('base64')
 expect(JSON.parse(Buffer.from(payload,'base64').toString())).toEqual({session:login.session,purpose:'sudo',digest:digest.toString('base64')})
 expect(()=>approvals.resolve(scope,payload,{})).toThrow()
 for(const other of [{...login,mode:'sftp' as const},{...login,route:'smartcard' as const}]){
  approvals.remember(scope,other)
  expect(()=>approvals.resolve(scope,payload,{})).toThrow()
  expect(()=>elevationPayload(other,data)).toThrow()
 }
 approvals.remember(scope,login)
 expect(()=>approvals.resolve({},payload,{})).toThrow()
 expect(()=>approvals.resolve(scope,payload,{'[fixture.invalid]:22':'changed'})).toThrow('指纹')
 for(const fields of [{username:'root'},{publicKey:'other'},{session:'other'},{digest:'AA=='},{purpose:'login'},{challenge:'other'}]){
  expect(()=>approvals.resolve(scope,send(fields),{})).toThrow()
 }
 expect(()=>elevationPayload(login,sudoSigningData(sudoNamespace(host,'root'),digest))).toThrow()
 const result=approvals.resolve(scope,payload,{})
 expect(result.elevation).toBe(true)
 expect(result.group[0].request).toEqual(login)
 expect(result.group[0].data).toEqual(data)
 expect(()=>approvals.resolve(scope,payload,{})).toThrow('已处理')
 const signal=new AbortController().signal
 for(const flags of [1,5]){
  const signature=Buffer.alloc(69,flags)
  const frames=child([{result:{signature:signature.toString('base64')}}])
  const reply=windowsElevation(login,data,root,'runtime',signal)
  if(flags===1)await expect(reply).rejects.toThrow('验证')
  else expect(await reply).toEqual(signature)
  expect(frames).toEqual([{payload}])
 }
})

it('keeps the Windows relay open while the Mac dialog is pending and withdraws on SSH cancellation',async()=>{
 const {utils}=await import('ssh2')
 const {windowsLogin}=await import('../src/main/fido')
 const {verifyLogin}=await import('../src/main/rdpLogin')
 const request=loginFixture('mac',utils)
 const {data}=verifyLogin(request,{})
 const controller=new AbortController()
 const stdin=new PassThrough()
 stdin.resume()
 launch.mockImplementationOnce((_exe,_args,_opts,finish)=>{
  stdin.once('finish',()=>finish(null,JSON.stringify({error:'rdp-login-ended'}),''))
  return {stdin,stdout:new PassThrough(),stderr:new PassThrough()}
 })
 vi.useFakeTimers()
 try{
  const pending=windowsLogin(request,data,'mac',root,'runtime',controller.signal)
  const result=expect(pending).rejects.toThrow('已取消')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(stdin.writableEnded).toBe(false)
  controller.abort()
  expect(stdin.writableEnded).toBe(true)
  await result
 }finally{vi.useRealTimers()}
})

it('distinguishes RDP transport failure from approval expiry and hides unknown helper messages',async()=>{
 const {utils}=await import('ssh2')
 const {windowsLogin}=await import('../src/main/fido')
 const {verifyLogin}=await import('../src/main/rdpLogin')
 const {SshLogin}=await import('../src/main/sshLogin')
 const {FidoAgent}=await import('../src/main/fidoAgent')
 const request=loginFixture('mac',utils)
 const {data}=verifyLogin(request,{})
 const agent=new FidoAgent({publicKey:request.publicKey,sign:vi.fn()},vi.fn(),vi.fn())
 const login=new SshLogin('agent',agent)
 for(const [error,expected] of [
  ['rdp-login-read','读取通道失败'],['rdp-login-cancelled','已取消'],['rdp-login-timeout','超时'],
  ['rdp-login-write','未能通过 RDP 发送'],['rdp-login-invalid','响应无效'],['unexpected detail','签名通道不可用']
 ]){
  child([{error}])
  const result=await windowsLogin(request,data,'mac',root,'runtime',new AbortController().signal).catch(e=>e)
  expect(result).toBeInstanceOf(Error)
  const message=login.failure(Object.assign(result,{level:'agent'}))
  expect(message).toContain(expected)
  expect(message).not.toContain(error)
 }
})

it('only client authorization opens a signing channel',async()=>{
 const {utils}=await import('ssh2')
 const {windowsLogin}=await import('../src/main/fido')
 const {verifyLogin}=await import('../src/main/rdpLogin')
 const signal=new AbortController().signal
 const card=loginFixture('smartcard',utils)
 await expect(windowsLogin(card,verifyLogin(card,{}).data,'smartcard',root,'runtime',signal)).rejects.toThrow('共享状态')
 const request=loginFixture('mac',utils)
 await expect(windowsLogin(request,Buffer.alloc(1),'mac',root,'runtime',signal)).rejects.toThrow('会话不匹配')
 expect(launch).not.toHaveBeenCalled()
 const signature=Buffer.alloc(69,5)
 const frames=child([{result:{signature:signature.toString('base64')}}])
 expect(await windowsLogin(request,verifyLogin(request,{}).data,'mac',root,'runtime',signal)).toEqual(signature)
 expect(launch.mock.calls[0][1]).toEqual(['--rdp-login'])
 expect(frames).toEqual([{payload:Buffer.from(JSON.stringify({purpose:'login',login:request})).toString('base64')}])
 expect(launch).toHaveBeenCalledOnce()
})

function probe(mode:string){
 launch.mockImplementationOnce((_exe,args,_options,finish)=>{
  expect(args).toEqual(['--fido-mode'])
  finish(null,mode,'')
 })
}

it('queries live sharing, rejects unknown or transitioning state and never guesses from reader presence',async()=>{
 const signal=new AbortController().signal
 for(const mode of ['client','card','client','local']){
  probe(mode)
  expect(await fidoMode(root,'runtime',signal)).toBe(mode)
 }
 for(const mode of ['busy','','unexpected']){
  probe(mode)
  await expect(fidoMode(root,'runtime',signal)).rejects.toThrow('共享状态')
 }
 expect(launch).toHaveBeenCalledTimes(7)
})

it.each(['read','create'] as const)('uses PC/SC for %s and handles the PIN in the interactive session',async action=>{
 const signal=new AbortController().signal
 probe('card')
 const frames=child([{serials:[12]},{result:{entries:[],used:0,limit:99}}])
 const fields=action==='create'?{action,serial:12,pin:'fixture',username:'dev',name:'master'} as const:
   {action,serial:12,pin:'fixture'} as const
 const mode=await fidoMode(root,'runtime',signal)
 await manageFido(action,root,'runtime',signal,vi.fn(),vi.fn(),(_,submit)=>submit(fields),mode)
 expect(frames).toEqual([{action},fields])
 expect(launch.mock.calls[1][1]).toContain('--rdp-card')
 expect(launch).toHaveBeenCalledTimes(2)
})

it('sends only a public read when sharing is disabled and never collects a Windows PIN',async()=>{
 const signal=new AbortController().signal
 probe('client')
 const mode=await fidoMode(root,'runtime',signal)
 const pin=vi.fn()
 const frames=child([{result:{remoteKeys:[publicFixture()]}}])
 await manageFido('read',root,'runtime',signal,vi.fn(),vi.fn(),pin,mode)
 expect(frames).toEqual([{action:'read'}])
 expect(pin).not.toHaveBeenCalled()
 expect(launch.mock.calls[1][1]).toEqual(['--client'])
 expect(launch.mock.calls[1][2].timeout).toBeGreaterThan(120000)
 expect(()=>manageFido('create',root,'runtime',signal,vi.fn(),vi.fn(),pin,mode)).toThrow('开启智能卡共享')
 expect(launch).toHaveBeenCalledTimes(2)
})

it('does not initiate client authorization after a card failure or change of state',async()=>{
 const signal=new AbortController().signal
 probe('card')
 child([{error:'未检测到 YubiKey'}])
 await expect(signFido(entry,undefined,'test',root,'runtime',signal,vi.fn(),true)).rejects.toThrow('未检测到')
 probe('client')
 await expect(waitForFido(root,'runtime',signal,true)).rejects.toThrow('已改变')
 expect(launch).toHaveBeenCalledTimes(3)
 expect(launch.mock.calls[1][1]).toContain('--rdp-card')
})

it.each(['card','client'])('keeps one PC/SC worker through PIN and touch, rechecking mode (%s)',async mode=>{
 const signal=new AbortController().signal
 const raw=Buffer.from('fixture'),id=createHash('sha256').update(raw).digest('hex')
 const saved={...entry,id,handle:undefined,publicKey:publicFixture()}
 const reference={...saved,handle:raw.toString('base64')}
 const stages:string[]=[],remember=vi.fn()
 probe('card')
 const kill=vi.fn()
 launch.mockImplementationOnce((_exe,args,_options,finish)=>{
  expect(args.at(-1)).toBe('--rdp-card')
  const stdin=new PassThrough(),stdout=new PassThrough(),stderr=new PassThrough()
  stdin.on('data',buf=>{
   const frame=JSON.parse(buf.toString())
   if(frame.action==='card-sign'){stderr.write('card-pin\n');return}
   expect(mode).toBe('card')
   expect(frame).toEqual({pin:'test-only'})
   stderr.end('touch\n')
   finish(null,JSON.stringify({result:{reference,signature:Buffer.alloc(69,5).toString('base64')}}),'')
  })
  return {stdin,stdout,stderr,kill}
 })
 probe(mode)
 const request=signCard(saved,'challenge',root,'runtime',signal,async()=>{stages.push('pin');return 'test-only'},
  ()=>stages.push('touch'),false,remember)
 if(mode==='card'){
  await expect(request).resolves.toHaveLength(69)
  expect(stages).toEqual(['pin','touch'])
  expect(remember).toHaveBeenCalledWith(expect.objectContaining({id,handle:reference.handle}))
 }else{
  await expect(request).rejects.toThrow('已改变')
  expect(kill).toHaveBeenCalledOnce()
  expect(remember).not.toHaveBeenCalled()
 }
 expect(launch.mock.calls.map(call=>call[1].at(-1))).toEqual(['--fido-mode','--rdp-card','--fido-mode'])
})

it('matches a public-only backup on the card before signing without sending a request to the Mac',async()=>{
 const signal=new AbortController().signal
 const raw=Buffer.from('fixture')
 const backup={...entry,id:createHash('sha256').update(raw).digest('hex'),publicKey:publicFixture(),handle:undefined}
 const reference={...backup,handle:raw.toString('base64')}
 probe('card')
 const frames=child([{result:{reference}}])
 const matched=await matchFido([entry,backup],'test-only',root,'runtime',signal,true)
 expect(matched).toMatchObject(reference)
 expect(frames[0].action).toBe('resolve')
 probe('card')
 const signed=child([{result:{signature:Buffer.alloc(69,5).toString('base64')}}])
 await signFido(matched,'test-only','test',root,'runtime',signal,vi.fn(),true)
 expect(signed[0]).toMatchObject({action:'sign',handle:reference.handle,pin:'test-only'})
 expect(launch.mock.calls.map(call=>call[1].at(-1))).toEqual(['--fido-mode','--rdp-card','--fido-mode','--rdp-card'])
})

it('sends only confirmed display fields and uses the same account and digest after saving',async()=>{
 const {outgoingPublicKeys,publicKeyPacket,receivedPublicKey}=await import('../src/main/rdpPublicKeys')
 const {remoteCredential,parseFidoCredentials,rememberFidoCredentials}=await import('../src/main/fidoCredentials')
 const source={...entry,application:'ssh:fixture',publicKey:publicFixture(),id:'a'.repeat(64),name:'主钥匙',username:'devops',deviceSerial:123}
 const legacy=publicKeyPacket(outgoingPublicKeys([source]))
 expect(JSON.parse(legacy)).toEqual([source.publicKey])
 const packet=publicKeyPacket(outgoingPublicKeys([source],true))
 expect(packet).toMatch(/^[ -~]+$/)
 const keys=JSON.parse(packet)
 const identity={name:'主钥匙',username:'devops',credentialIdHash:source.id}
 expect(keys).toEqual([{publicKey:source.publicKey,...identity}])
 child([{result:{remoteKeys:keys}}])
 const result=await manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),vi.fn())
 expect(result).toMatchObject({remoteKeys:[{...identity,application:source.application,publicKey:source.publicKey}]})
 for(const bad of [{name:'x\ny'},{username:123},{credentialIdHash:'bad'},{handle:'forbidden'}])
  expect(()=>receivedPublicKey({...keys[0],...bad})).toThrow()
 let data:string|undefined
 const store={read:()=>data,write:(_name:string,value:string)=>{data=value}}
 for(const route of ['mac','smartcard'] as const){
  const credential=remoteCredential(source.publicKey,'devops',route,identity)
  expect(credential.id).toBe(remoteCredential(source.publicKey,'devops',route).id)
  rememberFidoCredentials(store,[credential])
  expect(parseFidoCredentials(data!).at(-1)).toMatchObject({...identity,remote:route})
  expect(()=>remoteCredential(source.publicKey,'other',route,identity)).toThrow()
 }
})

it('preserves legacy smart-card IDs, skips incomplete previews and never rewrites identical reads',async()=>{
 const {remoteCredential,rememberRemoteKeys,listFidoCredentials}=await import('../src/main/fidoCredentials')
 const legacy=remoteCredential(publicFixture(),'devops','smartcard')
 let data=JSON.stringify({version:1,entries:[legacy]})
 const store={read:()=>data,write:vi.fn((_name:string,value:string)=>{data=value})}
 const key={name:'master',username:'devops',application:legacy.application,publicKey:legacy.publicKey!,credentialIdHash:'a'.repeat(64),fingerprint:'fixture'}
 const bad={...key,publicKey:publicFixture('ssh:other'),username:''}
 const result=rememberRemoteKeys(store,[key,bad])
 expect(result).toEqual({savedIds:[legacy.id],previews:[bad]})
 expect(listFidoCredentials(store)).toEqual([expect.objectContaining({name:'master',remote:'smartcard',id:legacy.id})])
 expect(rememberRemoteKeys(store,[key,bad])).toEqual(result)
 expect(store.write).toHaveBeenCalledTimes(1)
 expect(()=>rememberRemoteKeys(store,[{...key,credentialIdHash:'b'.repeat(64)}])).toThrow('摘要')
 expect(store.write).toHaveBeenCalledTimes(1)
})

it('keeps an RDP login available when the same device was previously read at the Windows console',async()=>{
 const {rememberRemoteKeys,listFidoCredentials}=await import('../src/main/fidoCredentials')
 const local={id:'a'.repeat(64),name:'master',application:'ssh:master',username:'devops',publicKey:publicFixture('ssh:master')}
 let data=JSON.stringify({version:1,entries:[local]})
 const store={read:()=>data,write:vi.fn((_name:string,value:string)=>{data=value})}
 const key={...local,credentialIdHash:local.id,fingerprint:'fixture'}
 const result=rememberRemoteKeys(store,[key])
 expect(result.savedIds).toEqual([local.id])
 expect(()=>rememberRemoteKeys(store,[{...key,credentialIdHash:'b'.repeat(64)}])).toThrow('摘要')
 expect(listFidoCredentials(store)).toEqual([local])
 expect(rememberRemoteKeys(store,[key])).toEqual(result)
 expect(store.write).not.toHaveBeenCalled()
})

it.each([0,1])('offers only the matched remote key at position %d and waits for the matching login bytes',async matchedIndex=>{
 const {utils}=await import('ssh2')
 const {windowsSelectLogin}=await import('../src/main/fido')
 const {verifyLoginGroup}=await import('../src/main/rdpLogin')
 const host=utils.parseKey(utils.generateKeyPairSync('ed25519').private)
 if(host instanceof Error)throw host
 const session=Buffer.alloc(32,17)
 const proof=host.sign(session)
 if(proof instanceof Error)throw proof
 const group={address:'example.test',username:'devops',port:22,mode:'terminal' as const,
   route:'mac' as const,publicKey:publicFixture('ssh:master'),alternates:[{route:'mac' as const,publicKey:publicFixture('ssh:standby')}],
   session:session.toString('base64'),hostKey:host.getPublicSSH().toString('base64'),
   signature:proof.toString('base64'),algorithm:host.type}
 const keys=verifyLoginGroup(group,{})
 expect(()=>verifyLoginGroup({...group,alternates:[{route:'mac',publicKey:group.publicKey}]},{})).toThrow()
 expect(()=>verifyLoginGroup({...group,alternates:[{...group.alternates[0],username:'root'} as any]},{})).toThrow()
 const signature=Buffer.alloc(69,5)
 const packets=child([{matchedIndex},{result:{signature:signature.toString('base64')}}])
 const picked=await windowsSelectLogin(group,root,'runtime',new AbortController().signal)
 expect(picked.index).toBe(matchedIndex)
 expect(packets).toHaveLength(1)
 await expect(picked.sign(keys[1-matchedIndex].data)).rejects.toThrow('不匹配')
 expect(packets).toHaveLength(1)
 expect(await picked.sign(keys[matchedIndex].data)).toEqual(signature)
 expect(packets[1]).toEqual({ready:true})
 await expect(picked.sign(keys[matchedIndex].data)).rejects.toThrow()
})
it('waits for remote SSH acceptance between matching a Mac resident key and signing',async()=>{
 Object.defineProperty(process,'platform',{value:'darwin'})
 const {approveMacLogin}=await import('../src/main/fido')
 const candidates=['master','standby'].map(v=>({publicKey:publicFixture('ssh:'+v),challenge:v}))
 const frames=child([{serials:[19]},{matchedIndex:1},{result:{signature:Buffer.alloc(69,5).toString('base64')}}])
 let proceed!:()=>void
 const matched=vi.fn(()=>new Promise<void>(resolve=>{proceed=resolve}))
 const result=approveMacLogin('','',root,'runtime',new AbortController().signal,vi.fn(),
   (serials,submit)=>submit({action:'read',serial:serials[0],pin:'fixture'}),{candidates,matched})
 await vi.waitFor(()=>expect(matched).toHaveBeenCalledWith(1))
 expect(frames).toHaveLength(2)
 proceed()
 expect(await result).toHaveLength(69)
 expect(frames[2]).toEqual({ready:true})
})

it('rechecks both SSH host key proofs on the Mac before accepting an alternate enrollment key',async()=>{
 const {utils}=await import('ssh2')
 const {RdpElevation,elevationPayload}=await import('../src/main/rdpLogin')
 const {sudoNamespace,sudoSigningData}=await import('../src/main/sudoAgent')
 const field=(data:Buffer)=>{const size=Buffer.alloc(4);size.writeUInt32BE(data.length);return Buffer.concat([size,data])}
 const session=Buffer.alloc(32,17)
 function makeProof(){
  const key=utils.parseKey(utils.generateKeyPairSync('ed25519').private)
  if(key instanceof Error)throw key
  const sign=(data:Buffer)=>{const sig=key.sign(data);if(sig instanceof Error)throw sig;return sig.toString('base64')}
  const host=key.getPublicSSH()
  const proof={hostKey:host.toString('base64'),algorithm:key.type,signature:sign(Buffer.concat([
   field(Buffer.from('hostkeys-prove-00@openssh.com')),field(session),field(host)]))}
  return {host,proof,signature:sign(session)}
 }
 const primary=makeProof(),other=makeProof()
 const request={...loginFixture('mac',utils),...primary.proof,signature:primary.signature,session:session.toString('base64'),mode:'terminal' as const}
 const data=sudoSigningData(sudoNamespace(other.host,request.username),Buffer.alloc(64,4))
 const approvals=new RdpElevation(),scope={}
 approvals.remember(scope,request)
 expect(()=>elevationPayload(request,data)).toThrow()
 const payload=elevationPayload(request,data,[primary.proof,other.proof])
 const fields=JSON.parse(Buffer.from(payload,'base64').toString())
 for(const proofs of [[other.proof,primary.proof],[primary.proof],null,
  [{...primary.proof,signature:primary.signature},other.proof],[primary.proof,{...other.proof,signature:other.signature}]]){
  const changed=Buffer.from(JSON.stringify({...fields,proofs})).toString('base64')
  expect(()=>approvals.resolve(scope,changed,{})).toThrow()
 }
 expect(approvals.resolve(scope,payload,{}).group[0].data).toEqual(data)
 expect(()=>approvals.resolve(scope,payload,{})).toThrow('已处理')
})
