import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Host } from '../src/shared/model'
import type { SshEvent } from '../src/shared/ssh'
const mocks = vi.hoisted(()=>({clients:[] as any[]}))
vi.mock('ssh2',async importOriginal=>{
 const real=await importOriginal<typeof import('ssh2')>()
 const {EventEmitter}=await import('node:events')
 class Channel extends EventEmitter { stderr=new EventEmitter() as any; setWindow=vi.fn(); pause=vi.fn(); resume=vi.fn(); write=vi.fn((_s:string,callback:()=>void)=>{callback();return true});destroy=vi.fn(()=>this.emit('close'));constructor(){super();this.stderr.pause=vi.fn();this.stderr.resume=vi.fn()} }
 class Client extends EventEmitter {
  channel=new Channel();options:any
  constructor(){super();mocks.clients.push(this)}
  connect(options:any){this.options=options;queueMicrotask(()=>options.hostVerifier(Buffer.from('host-key'),(ok:boolean)=>{if(ok)this.emit('ready')}));return this}
  shell(_window:any,callback:any){callback(null,this.channel)}
  destroy(){this.emit('close')}
  end(){this.emit('close')}
 }
 return {...real,Client,default:{...real,Client}}
})
import * as terminalAccount from '../src/main/terminalAccount'
import { HostTrust, SshSessions } from '../src/main/ssh'
const host:Host={id:'test',name:'test',address:'198.51.100.7',port:22,username:'qa-user',group:'',tags:[],auth:'password',favorite:false,note:''}
// This transport has no remote procfs. Individual tests can change the foreground result.
beforeEach(()=>{vi.spyOn(terminalAccount,'foregroundShellUid').mockResolvedValue('1001')})
afterEach(()=>vi.mocked(terminalAccount.foregroundShellUid).mockRestore?.())
let folders:string[]=[]
afterEach(async()=>{for(const f of folders)await rm(f,{recursive:true,force:true});folders=[];mocks.clients=[]})
async function trustFile(){const f=await mkdtemp(join(tmpdir(),'termdesk-trust-'));folders.push(f);return join(f,'known.json')}
describe('host identity verification (no network)',()=>{
 it('persists SHA256 and asks again before replacing a changed identity',async()=>{
  const confirm=vi.fn(async()=>true), file=await trustFile(), trust=new HostTrust(file,confirm)
  expect(await trust.verify(host,Buffer.from('first'))).toBe(true)
  expect(await trust.verify(host,Buffer.from('first'))).toBe(true)
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(await readFile(file,'utf8')).toContain('SHA256:')
  expect(await trust.verify(host,Buffer.from('changed'))).toBe(true)
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(confirm.mock.calls[1]).toHaveLength(3)
  expect(await trust.verify(host,Buffer.from('changed'))).toBe(true)
  expect(confirm).toHaveBeenCalledTimes(2)
 })
 it('rejects cancellation without persisting trust',async()=>{const file=await trustFile();const trust=new HostTrust(file,async()=>false);expect(await trust.verify(host,Buffer.from('first'))).toBe(false);await expect(readFile(file)).rejects.toThrow()})
 it('reuses a saved fingerprint across host records, accounts and application restarts',async()=>{
  const file=await trustFile(),confirm=vi.fn(async()=>true),first=new HostTrust(file,confirm),key=Buffer.from('trusted-key')
  expect(await first.verify(host,key)).toBe(true)
  const restartedConfirm=vi.fn(async()=>false),restarted=new HostTrust(file,restartedConfirm)
  expect(await restarted.verify({...host,id:'another-host',name:'renamed',username:'another-account'},key)).toBe(true)
  expect(confirm).toHaveBeenCalledTimes(1);expect(restartedConfirm).not.toHaveBeenCalled()
  const before=await readFile(file,'utf8')
  expect(await restarted.verify(host,Buffer.from('replacement-key'))).toBe(false)
  expect(await readFile(file,'utf8')).toBe(before);expect(restartedConfirm).toHaveBeenCalledTimes(1)
 })
 it('confirms concurrent first connections once and treats a different port as a new endpoint',async()=>{
  const file=await trustFile(),confirm=vi.fn(async()=>true),trust=new HostTrust(file,confirm),key=Buffer.from('shared-host-key')
  expect(await Promise.all([trust.verify(host,key),trust.verify({...host,id:'second'},key),trust.verify({...host,username:'other'},key)])).toEqual([true,true,true])
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(await trust.verify({...host,port:2222},key)).toBe(true)
  expect(confirm).toHaveBeenCalledTimes(2)
 })
 it('fails closed on corrupt trust records',async()=>{const file=await trustFile();await writeFile(file,'[]');const confirm=vi.fn(async()=>true);await expect(new HostTrust(file,confirm).verify(host,Buffer.from('first'))).rejects.toThrow('读取失败');expect(confirm).not.toHaveBeenCalled()})
})
describe('SSH lifecycle (mock transport, no network)',()=>{
 it('retries a failed synchronous SFTP open and shares the successful retry',async()=>{
  const sessions=new SshSessions(()=>{},async()=>true)
  const id=sessions.create(host,'sftp')
  sessions.connect(id,{password:'test-only'})
  await vi.waitFor(()=>expect(sessions.hasActive()).toBe(true))
  await Promise.resolve()
  const client=mocks.clients[0]
  client.sftp=vi.fn().mockImplementationOnce((done)=>done(new Error('temporarily unavailable')))
    .mockImplementation((done)=>done(null,client.channel))
  await expect(sessions.getSftp(id)).rejects.toThrow()
  const retry=sessions.getSftp(id)
  expect(sessions.getSftp(id)).toBe(retry)
  await expect(retry).resolves.toBe(client.channel)
  expect(client.sftp).toHaveBeenCalledTimes(2)
  sessions.closeAll()
 })
 it('isolates two terminal sessions created from the same host configuration',async()=>{
  const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),async()=>true)
  const first=sessions.create(host),second=sessions.create(host)
  expect(first).not.toBe(second)
  expect(sessions.host(first).id).toBe(host.id);expect(sessions.host(second).id).toBe(host.id)
  sessions.connect(first,{password:'test-only'});sessions.connect(second,{password:'test-only'})
  await vi.waitFor(()=>expect([first,second].every(id=>events.some(e=>e.id===id&&e.type==='state'&&e.state==='connected'))).toBe(true))
  const [a,b]=mocks.clients
  sessions.write(first,'first\r');sessions.write(second,'second\r')
  expect(a.channel.write).toHaveBeenCalledWith('first\r',expect.any(Function));expect(a.channel.write).toHaveBeenCalledTimes(1)
  expect(b.channel.write).toHaveBeenCalledWith('second\r',expect.any(Function));expect(b.channel.write).toHaveBeenCalledTimes(1)
  sessions.resize(first,90,25);sessions.resize(second,110,35)
  expect(a.channel.setWindow).toHaveBeenCalledWith(25,90,0,0);expect(a.channel.setWindow).toHaveBeenCalledTimes(1)
  expect(b.channel.setWindow).toHaveBeenCalledWith(35,110,0,0);expect(b.channel.setWindow).toHaveBeenCalledTimes(1)
  const firstOutput=Buffer.from('first output'),secondOutput=Buffer.from('second output')
  a.channel.emit('data',firstOutput);b.channel.emit('data',secondOutput)
  expect(events.filter(e=>e.type==='data')).toEqual([{id:first,type:'data',data:firstOutput.toString('base64'),bytes:firstOutput.length},{id:second,type:'data',data:secondOutput.toString('base64'),bytes:secondOutput.length}])
  sessions.close(first)
  expect(a.channel.destroy).toHaveBeenCalledOnce();expect(b.channel.destroy).not.toHaveBeenCalled()
  expect(()=>sessions.write(first,'closed')).toThrow('会话不存在')
  sessions.write(second,'still connected\r')
  expect(b.channel.write).toHaveBeenLastCalledWith('still connected\r',expect.any(Function))
  expect(sessions.hasActive()).toBe(true)
  expect(events.some(e=>e.id===second&&e.type==='state'&&e.state==='closed')).toBe(false)
  sessions.close(second);expect(sessions.hasActive()).toBe(false)
 })
 it('forwards PTY input, binary output and resize; releases closed sessions',async()=>{
  const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),async()=>true);const id=sessions.create(host);sessions.resize(id,120,40);sessions.connect(id,{password:'test-only'})
  await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(true))
  const c=mocks.clients[0];sessions.write(id,'echo test\r');expect(c.channel.write).toHaveBeenCalled();sessions.resize(id,90,25);expect(c.channel.setWindow).toHaveBeenCalledWith(25,90,0,0)
  const bytes=Buffer.from('中文\x1b[32m');c.channel.emit('data',bytes);expect(events).toContainEqual({id,type:'data',data:bytes.toString('base64'),bytes:bytes.length})
  c.channel.emit('data',Buffer.alloc(300000));expect(c.channel.pause).toHaveBeenCalled();sessions.ack(id,300000+bytes.length);expect(c.channel.resume).toHaveBeenCalled()
  sessions.close(id);expect(sessions.hasActive()).toBe(false);expect(()=>sessions.write(id,'x')).toThrow('会话不存在')
 })
 it('blocks authentication when host identity is rejected',async()=>{const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),async()=>false);const id=sessions.create(host);sessions.connect(id,{password:'test-only'});await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='error')).toBe(true));expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(false)})
 it('does not revive a cancelled session after late verification',async()=>{let approve!:(ok:boolean)=>void;const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),()=>new Promise(resolve=>{approve=resolve}));const id=sessions.create(host);sessions.connect(id,{});await vi.waitFor(()=>expect(approve).toBeTypeOf('function'));sessions.close(id);approve(true);await Promise.resolve();expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(false)})
 it('distinguishes a pending fingerprint dialog from an authentication timeout',async()=>{
  const events:SshEvent[]=[]
  const sessions=new SshSessions(e=>events.push(e),()=>new Promise(()=>{}))
  const id=sessions.create(host)
  sessions.connect(id,{})
  await vi.waitFor(()=>expect(events.at(-1)).toMatchObject({state:'verifying'}))
  mocks.clients[0].emit('error',Object.assign(Error('private fixture'),{level:'client-timeout'}))
  expect(events.at(-1)).toMatchObject({state:'error',message:'等待服务器身份确认超时'})
  sessions.closeAll()
 })
 it('redacts raw authentication error messages',async()=>{const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),async()=>true);const id=sessions.create(host);sessions.connect(id,{});mocks.clients[0].emit('error',Object.assign(new Error('secret-value'),{level:'client-authentication'}));expect(JSON.stringify(events)).not.toContain('secret-value')})
})

describe('SSH idle/half-closed recovery',()=>{
 async function connected(){const events:SshEvent[]=[];const sessions=new SshSessions(e=>events.push(e),async()=>true),id=sessions.create(host);sessions.connect(id,{password:'fixture'});await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(true));return{sessions,id,events,client:mocks.clients.at(-1)}}
 it('keeps protocol keepalives enabled and closes an ended transport even before its close event',async()=>{
  const f=await connected();expect(f.client.options.keepaliveInterval).toBe(15000);expect(f.client.options.keepaliveCountMax).toBe(3)
  f.client.emit('end');expect(f.events.at(-1)).toMatchObject({type:'state',state:'closed'});expect(f.sessions.hasActive()).toBe(false);expect(()=>f.sessions.write(f.id,'x')).toThrow('尚未连接');f.sessions.closeAll()
 })
 it('does not report successful input on an unwritable idle channel',async()=>{
  const f=await connected();f.client.channel.writable=false
  expect(()=>f.sessions.write(f.id,'x')).toThrow('已失效');expect(f.events.at(-1)).toMatchObject({type:'state',state:'error'});expect(f.client.channel.write).not.toHaveBeenCalled();f.sessions.closeAll()
 })
 it('turns asynchronous write failure into a terminal state without exposing raw errors',async()=>{
  const f=await connected();f.client.channel.write.mockImplementation((_text:string,callback:(error:Error)=>void)=>{callback(new Error('fixture-sensitive-transport-detail'));return false})
  f.sessions.write(f.id,'x');expect(f.events.at(-1)).toMatchObject({type:'state',state:'error'});expect(JSON.stringify(f.events)).not.toContain('fixture-sensitive-transport-detail');f.sessions.closeAll()
 })
 it('never revives a session when ready arrives after its keepalive timeout',async()=>{
  const f=await connected();f.client.emit('error',Object.assign(new Error('keepalive'),{level:'client-timeout'}));expect(f.events.at(-1)).toMatchObject({message:'SSH 连接超时，请检查网络和服务器状态'});const count=f.events.length;f.client.emit('ready');f.client.channel.emit('data',Buffer.from('late output'));expect(f.events.length).toBe(count);const verified=vi.fn();f.client.options.hostVerifier(Buffer.from('late-key'),verified);expect(verified).toHaveBeenCalledWith(false);expect(f.events.length).toBe(count);f.sessions.closeAll()
 })
})

it('keeps the pending hardware login alive until PIN input resumes after unlock',async()=>{
 const events:SshEvent[]=[]
 // This mock otherwise reports ready before the agent has signed.
 let approve!:(ok:boolean)=>void
 const sessions=new SshSessions(event=>events.push(event),()=>new Promise(resolve=>{approve=resolve}))
 const id=sessions.create({...host,auth:'key'})
 const blob=Buffer.from('isolated identity')
 const key={publicKey:'sk-ssh-ed25519@openssh.com '+blob.toString('base64'),sign:vi.fn().mockResolvedValue(Buffer.alloc(64))}
 sessions.connect(id,{},undefined,key)
 const agent=mocks.clients.at(-1).options.agent
 agent.sign({getPublicSSH:()=>blob},Buffer.from('fixture'),{},vi.fn())
 await vi.waitFor(()=>expect(events).toContainEqual({type:'fido-pin',id}))
 sessions.lock()
 expect(key.sign).not.toHaveBeenCalled()
 sessions.submitPin(id,'fixture')
 await vi.waitFor(()=>expect(key.sign).toHaveBeenCalledOnce())
 approve(true)
 await vi.waitFor(()=>expect(events.some(e=>e.type==='state' && e.state==='connected')).toBe(true))
 sessions.closeAll()
})

it('cancels an unfinished hardware login on OS lock without disconnecting active sessions',async()=>{
 const events:SshEvent[]=[]
 const sessions=new SshSessions(event=>events.push(event),async target=>target.id===host.id)
 const active=sessions.create(host)
 sessions.connect(active,{password:'fixture'})
 await vi.waitFor(()=>expect(events).toContainEqual(expect.objectContaining({id:active,state:'connected'})))
 const pending=sessions.create({...host,id:'pending',auth:'key'})
 const blob=Buffer.from('isolated identity')
 const key={publicKey:'sk-ssh-ed25519@openssh.com '+blob.toString('base64'),touchOnly:true,
  sign:vi.fn((_pin:unknown,_challenge:string,signal:AbortSignal)=>new Promise<Buffer>((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
  }))}
 sessions.connect(pending,{},undefined,key)
 const agent=mocks.clients.at(-1).options.agent
 agent.sign({getPublicSSH:()=>blob},Buffer.from('fixture'),{},vi.fn())
 expect(key.sign).toHaveBeenCalledOnce()
 sessions.lock()
 sessions.cancelHardwareLogin()
 expect(key.sign.mock.calls[0][2].aborted).toBe(true)
 expect(events).toContainEqual(expect.objectContaining({id:pending,state:'error'}))
 expect(()=>sessions.write(active,'fixture')).not.toThrow()
 sessions.closeAll()
})

it('preserves a handshake across lock and clears login material when authentication completes',async()=>{
 let confirm!:(ok:boolean)=>void
 const events:SshEvent[]=[], clear=vi.fn()
 const sessions=new SshSessions(event=>events.push(event),()=>new Promise(resolve=>{confirm=resolve}))
 const id=sessions.create(host)
 sessions.connect(id,{password:'fixture'})
 mocks.clients.at(-1).options.registerAuthCleanup(clear)
 await vi.waitFor(()=>expect(confirm).toBeTypeOf('function'))
 sessions.lock()
 expect(clear).not.toHaveBeenCalled()
 confirm(true)
 await vi.waitFor(()=>expect(events.some(event=>event.type==='state' && event.state==='connected')).toBe(true))
 expect(clear).toHaveBeenCalledOnce()
 sessions.closeAll()
 expect(clear).toHaveBeenCalledOnce()
})

it('creates only a new user in an idle, freshly verified su shell',async()=>{
  vi.mocked(terminalAccount.foregroundShellUid).mockResolvedValue('0')
  const probe=vi.spyOn(await import('../src/main/sshPortMigration'),'probeSshPort').mockResolvedValue(undefined)
  const connection=vi.spyOn(await import('../src/main/firewallActivation'),'sshConnectionEnvironment').mockResolvedValue("export SSH_CONNECTION='192.0.2.1 45000 192.0.2.2 22'")
  const root=vi.spyOn(terminalAccount,'terminalIsRoot').mockResolvedValue(true)
  const stage=vi.spyOn(terminalAccount,'withVerifiedTerminalScript').mockImplementation((_client,user,script,_signal,run)=>{
    expect(user).toBe(host.username)
    expect(script).toContain('user=operator')
    return run(script.includes('policy=allowUsers')?'verified-allow':'verified-create')
  })
  const sessions=new SshSessions(()=>{},async()=>true,vi.fn(),()=>({read:()=>'',save:vi.fn(),clear:vi.fn()}))
  const id=sessions.create(host)
  const account={mode:'terminal' as const,username:'operator',sudo:false,credentialId:'00000000-0000-4000-a000-000000000001'}
  const create=()=>sessions.createAccount(id,account,['ssh-ed25519 AQID'])
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    const channel=mocks.clients[0].channel
    channel.emit('data',Buffer.from('root@ubuntu:~# '))
    await expect(create()).rejects.toThrow('刷新')
    await sessions.terminalAccountRoot(id)
    await expect(sessions.createAccount(id,{...account,username:host.username},['ssh-ed25519 AQID'])).rejects.toThrow('当前登录账户')
    root.mockResolvedValueOnce(false)
    await expect(create()).rejects.toThrow('root 提示符')
    expect(channel.write).not.toHaveBeenCalled()
    await sessions.terminalAccountRoot(id)
    sessions.write(id,'unfinished')
    await expect(create()).rejects.toThrow('当前终端输入')
    sessions.write(id,'\x03')
    channel.emit('data',Buffer.from('\r\nroot@ubuntu:~# '))
    await sessions.terminalAccountRoot(id)
    const request=create()
    await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledTimes(3))
    const command:string=channel.write.mock.calls[2][0]
    expect(command).toContain('verified-create')
    const marker=command.match(/TD_[0-9a-f]+/)![0]
    channel.emit('data',Buffer.from(['',marker,marker+'|TD_UID=1002',marker+'|'+marker+':0','root# '].join('\r\n')))
    await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledTimes(4))
    const update:string=channel.write.mock.calls[3][0]
    expect(update).toContain('verified-allow')
    const next=update.match(/TD_[0-9a-f]+/)![0]
    channel.emit('data',Buffer.from(['',next,next+'|added',next+'|'+next+':0','root# '].join('\r\n')))
    await expect(request).resolves.toMatchObject({username:'operator',port:22,keyStatus:'installed',allowUsers:'added'})
    expect(sessions.host(id).username).toBe(host.username)
    expect(probe).toHaveBeenCalledOnce()
  } finally { sessions.closeAll();probe.mockRestore();stage.mockRestore();root.mockRestore();connection.mockRestore() }
})

it.each(['success','failure','pending input'] as const)('automatically applies the existing account configuration after su: %s',async scenario=>{
  const linux=await import('../src/main/linuxAccount')
  const users=vi.spyOn(linux,'listLinuxUsers').mockResolvedValue({isRoot:false,users:[
    {username:host.username,uid:1001,home:'/home/qa-user',status:'ok'}
  ]})
  const root=vi.spyOn(terminalAccount,'terminalIsRoot').mockResolvedValue(true)
  const stage=vi.spyOn(terminalAccount,'withVerifiedTerminalScript').mockImplementation((_client,_user,_script,_signal,run)=>run('verified-account'))
  const sessions=new SshSessions(()=>{},async()=>true,async()=>{},()=>({read:()=>'',save:()=>{},clear:()=>{}}))
  const id=sessions.create(host)
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    const channel=mocks.clients[0].channel
    channel.emit('data',Buffer.from('[root@rocky-lab devops]# '))
    await sessions.terminalAccountRoot(id)
    if(scenario==='pending input')sessions.write(id,'unfinished')
    const request=sessions.configureLoginAccount(id,host.username,['ssh-ed25519 AQID'],false)
    if(scenario==='pending input'){
      await expect(request).rejects.toThrow('当前终端输入')
      expect(channel.write.mock.calls.map(([data]:[string])=>data)).toEqual(['unfinished'])
      return
    }
    await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledOnce())
    const command:string=channel.write.mock.calls[0][0]
    expect(command).toMatch(/verified-account.*\r$/)
    const marker=command.match(/TD_[0-9a-f]+/)![0]
    const code=scenario==='success'?0:31
    channel.emit('data',Buffer.from(['',marker,marker+'|'+marker+':'+code,'root# '].join('\r\n')))
    if(code)await expect(request).rejects.toThrow('退出码 31')
    else await expect(request).resolves.toBeUndefined()
  } finally {sessions.closeAll();stage.mockRestore();root.mockRestore();users.mockRestore()}
})

it('rechecks the foreground shell and runs confirmed cleanup in that terminal after su',async()=>{
 const events:SshEvent[]=[]
 const sessions=new SshSessions(event=>events.push(event),async()=>true,async()=>{},
   ()=>({read:()=>'',save:()=>{},clear:()=>{}}))
 const id=sessions.create(host)
 const target={username:'old',uid:1002,home:'/home/old',status:'ok' as const}
 const probe=vi.spyOn(terminalAccount,'terminalIsRoot')
 const run=vi.spyOn(terminalAccount,'runTerminalAccountScript')
 try {
   sessions.connect(id,{})
   await vi.waitFor(()=>expect(events.some(e=>e.type==='state' && e.state==='connected')).toBe(true))
   probe.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
   expect(await sessions.terminalAccountRoot(id)).toBe(true)
   await expect(sessions.removeLinuxUser(id,target,false)).rejects.toThrow('切换到 root')
   await expect(sessions.removeLinuxUser(id,{...target,username:host.username},false)).rejects.toThrow('登录账号')
   expect(run).not.toHaveBeenCalled()
   probe.mockResolvedValue(true)
   run.mockImplementation(async(client,channel,login,script,_signal,ready)=>{
     expect(client).toBe(mocks.clients[0])
     expect(channel).toBe(mocks.clients[0].channel)
     expect(login).toBe(host.username)
     expect(script).toContain('old\n1002\n/home/old\n')
     ready()
     return 31
   })
   await expect(sessions.removeLinuxUser(id,target,false)).rejects.toThrow('账号信息已变化')
   expect(events).toContainEqual({id,type:'cleanup-command-ready'})
   run.mockResolvedValueOnce(0)
   await expect(sessions.removeLinuxUser(id,target,false)).resolves.toBeUndefined()
 } finally {
   sessions.closeAll()
   probe.mockRestore()
   run.mockRestore()
 }
})

it('reads UFW rules from the selected su shell only on an explicit refresh', async () => {
  const ops = await import('../src/main/operations')
  const info = {manager:'ufw' as const,peer:'192.0.2.1',port:22,status:'',active:null,terminalOnly:true}
  const query = vi.spyOn(ops,'runOperation').mockResolvedValue(info)
  const probe = vi.spyOn(terminalAccount,'terminalIsRoot')
  const events: SshEvent[] = []
  const sessions = new SshSessions(event=>events.push(event),async()=>true)
  const id = sessions.create(host)
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(events.some(e=>e.type==='state' && e.state==='connected')).toBe(true))
    const channel = mocks.clients[0].channel
    expect(await sessions.operation(id,'firewall',undefined)).toEqual(info)
    expect(channel.write).not.toHaveBeenCalled()
    probe.mockResolvedValueOnce(false)
    await expect(sessions.operation(id,'firewall',{useTerminal:true})).resolves.toEqual(info)
    expect(channel.write).not.toHaveBeenCalled()
    probe.mockResolvedValue(true)
    channel.emit('data', Buffer.from('root# '))
    const read = sessions.operation(id,'firewall',{useTerminal:true})
    await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledOnce())
    const command = channel.write.mock.calls[0][0] as string
    expect(command).toContain('ufw status verbose')
    expect(command).toMatch(/\r$/)
    const marker = command.match(/TD_[0-9a-f]+/)![0]
    const rule = '8443/tcp on eth0  ALLOW IN  192.0.2.10'
    const prefix = marker+'|'
    const response = command+'\r\n'+marker+'\r\n'+prefix+'Status: active\r\n'+prefix+rule+'\r\n'
    for (const char of response) channel.emit('data',Buffer.from(char))
    channel.emit('data',Buffer.from('其他终端消息\r\n'+prefix+marker+':0\r\nroot# '))
    expect(await read).toEqual({...info,active:true,status:'Status: active\n'+rule})
    const visible = events.flatMap(event=>event.type==='data' ? [Buffer.from(event.data,'base64')] : [])
    expect(Buffer.concat(visible).toString()).toBe('root# \r\n其他终端消息\r\nroot# ')
    query.mockResolvedValueOnce({...info,active:false,status:'Status: inactive',terminalOnly:false})
    expect(await sessions.operation(id,'firewall',{useTerminal:true})).toMatchObject({active:false})
    expect(channel.write).toHaveBeenCalledTimes(1)
  } finally {
    sessions.closeAll()
    probe.mockRestore()
    query.mockRestore()
  }
})

describe('quiet firewall refresh after su', () => {
  async function connect(manager: 'ufw'|'firewalld') {
    const ops = await import('../src/main/operations')
    vi.spyOn(ops, 'runOperation').mockResolvedValue({manager, peer:'192.0.2.1', port:22, status:'', active:null, terminalOnly:true})
    vi.spyOn(terminalAccount, 'terminalIsRoot').mockResolvedValue(true)
    const events: SshEvent[] = []
    const sessions = new SshSessions(event => events.push(event), async () => true)
    const id = sessions.create(host)
    sessions.connect(id, {})
    await vi.waitFor(() => expect(events.some(e => e.type === 'state' && e.state === 'connected')).toBe(true))
    return {sessions, id, events, channel:mocks.clients.at(-1).channel}
  }

  afterEach(() => vi.restoreAllMocks())

  it('keeps partial input intact and skips a busy or changed prompt', async () => {
    const {sessions, id, channel, events} = await connect('ufw')
    try {
      sessions.write(id, 'echo')
      await expect(sessions.operation(id, 'firewall', {useTerminal:true})).rejects.toThrow('当前输入')
      sessions.write(id, '\x03')
      channel.emit('data', Buffer.from('> '))
      await expect(sessions.operation(id, 'firewall', {useTerminal:true})).rejects.toThrow('无法识别')
      channel.emit('data', Buffer.from('\r\nroot# '))
      const checking = sessions.operation(id, 'firewall', {useTerminal:true})
      sessions.write(id, 'pwd\r')
      channel.emit('data', Buffer.from('/tmp\r\nroot# '))
      await expect(checking).rejects.toThrow('终端正在使用')
      expect(channel.write.mock.calls.map(([data]: [string]) => data)).toEqual(['echo', '\x03', 'pwd\r'])
    } finally { sessions.closeAll() }
  })

  it.each([false, true])('submits reviewed rules after su and keeps the receipt in the panel (error %s)', async failed => {
    const {sessions,id,channel,events} = await connect('ufw')
    try {
      const linux = await import('../src/main/linuxAccount')
      vi.spyOn(linux,'execute').mockResolvedValue({code:0,output:'192.0.2.1 12345 192.0.2.2 32221'})
      vi.spyOn(terminalAccount,'withVerifiedTerminalScript').mockImplementation((_client,_user,_script,_signal,run)=>run('verified-command'))
      channel.emit('data',Buffer.from('root# '))
      events.length = 0
      const request = sessions.operation(id,'apply',{manager:'ufw',useTerminal:true,rules:[
        {direction:'in',protocol:'tcp',action:'allow',port:443,source:'0.0.0.0/0',note:''}
      ]})
      await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledOnce())
      const command:string = channel.write.mock.calls[0][0]
      expect(command).toMatch(/verified-command.*\r$/)
      const marker = command.match(/TD_[0-9a-f]+/)![0]
      const json = JSON.stringify(failed ? {error:'规则冲突'} : {data:{done:1,error:''}})
      channel.emit('data',Buffer.from([command,marker,marker+'|'+json,marker+'|'+marker+':0','root# '].join('\r\n')))
      if (failed) await expect(request).rejects.toThrow('规则冲突')
      else expect(await request).toEqual({done:1,error:''})
      const visible = events.flatMap(e=>e.type==='data' ? [Buffer.from(e.data,'base64')] : [])
      expect(Buffer.concat(visible).toString()).toBe('\r\x1b[2Kroot# ')
    } finally { sessions.closeAll() }
  })

  it.each([0, 1])('routes firewalld zones, policies and errors to the panel (exit %i)', async (code) => {
    const {sessions, id, channel, events} = await connect('firewalld')
    try {
      channel.emit('data', Buffer.from('[root@rocky ~]# '))
      events.length = 0
      const read = sessions.operation(id, 'firewall', {useTerminal:true})
      await vi.waitFor(() => expect(channel.write).toHaveBeenCalledOnce())
      const command: string = channel.write.mock.calls[0][0]
      const marker = command.match(/TD_[0-9a-f]+/)![0]
      const zone = 'public\n  target: default'
      const status = code ? 'permission denied' : [zone, 'TD_ZONES', zone, 'TD_POLICIES', 'td-host-out'].join('\n')
      const lines = status.split('\n').map(line => marker + '|' + line)
      channel.emit('data', Buffer.from([command, marker, ...lines, marker+'|'+marker+':'+code, 'root# '].join('\r\n')))
      if (code) await expect(read).rejects.toThrow('permission denied')
      else expect(await read).toMatchObject({active:true, zone:'public', status:zone, zoneStatus:zone, policies:'td-host-out'})
      const visible = events.flatMap(e => e.type === 'data' ? [Buffer.from(e.data, 'base64')] : [])
      expect(Buffer.concat(visible).toString()).toBe('\r\x1b[2Kroot# ')
    } finally { sessions.closeAll() }
  })
})

describe('directory scan after su', () => {
  afterEach(() => vi.restoreAllMocks())
  async function connect() {
    const ops = await import('../src/main/operations')
    const normal = vi.spyOn(ops,'runOperation').mockResolvedValue([])
    const probe = vi.spyOn(terminalAccount,'terminalIsRoot').mockResolvedValue(true)
    const staged = vi.spyOn(terminalAccount,'withVerifiedTerminalScript').mockImplementation((_client,_user,_script,_signal,run)=>run('verified-scan'))
    const events:SshEvent[]=[]
    const sessions=new SshSessions(event=>events.push(event),async()=>true)
    const id=sessions.create(host)
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(events.some(e=>e.type==='state' && e.state==='connected')).toBe(true))
    const channel=mocks.clients.at(-1).channel
    channel.emit('data',Buffer.from('root# '))
    return {sessions,id,channel,normal,probe,staged}
  }
  it('uses the verified root terminal for the selected path and handles cancellation',async()=>{
    const {sessions,id,channel,normal,staged}=await connect()
    try {
      const path="/root/a'b\nTD_DISK_INPUT"
      const rows=[{path:path+'/subdir',size:4096}]
      const reading=sessions.operation(id,'directories',{path})
      await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledOnce())
      expect(staged.mock.calls[0][2]).toContain(JSON.stringify({kind:'directories',input:{path}}))
      const marker=channel.write.mock.calls[0][0].match(/TD_[0-9a-f]+/)[0]
      channel.emit('data',Buffer.from(['',marker,marker+'|'+JSON.stringify({data:rows}),marker+'|'+marker+':0','root# '].join('\r\n')))
      expect(await reading).toEqual(rows)
      const again=sessions.operation(id,'directories',{path})
      await vi.waitFor(()=>expect(channel.write).toHaveBeenCalledTimes(2))
      sessions.cancelScan(id)
      await expect(again).rejects.toThrow('扫描已取消')
      expect(channel.write.mock.calls.at(-1)[0]).toBe('\x03')
      expect(normal).not.toHaveBeenCalled()
    } finally {sessions.closeAll()}
  })
  it('keeps ordinary scans on the login channel and protects pending input',async()=>{
    const {sessions,id,normal,probe,staged}=await connect()
    try {
      probe.mockResolvedValue(false)
      expect(await sessions.operation(id,'directories',{path:'/tmp'})).toEqual([])
      probe.mockResolvedValue(true)
      sessions.write(id,'echo')
      normal.mockRejectedValueOnce(new Error('du: Permission denied'))
      await expect(sessions.operation(id,'directories',{path:'/root'})).rejects.toThrow('SSH 登录账户')
      expect(probe).toHaveBeenCalledOnce()
      expect(staged).not.toHaveBeenCalled()
    } finally {sessions.closeAll()}
  })
})

it('follows Docker output on a separate channel and closes only the matching subscription',async()=>{
  const ops=await import('../src/main/operations')
  const {EventEmitter}=await import('node:events')
  const snapshot={lines:['old'],running:true,exit:0,restarts:2}
  const run=vi.spyOn(ops,'runOperation').mockResolvedValue(snapshot)
  const events:SshEvent[]=[]
  const sessions=new SshSessions(event=>events.push(event),async()=>true)
  const id=sessions.create(host)
  const token='01234567-89ab-cdef-0123-456789abcdef'
  const container='a'.repeat(64)
  try{
    sessions.connect(id,{})
    const client=mocks.clients[0]
    await vi.waitFor(()=>expect(client.channel.listenerCount('data')).toBeGreaterThan(0))
    const stream=Object.assign(new EventEmitter(),{stderr:{resume:vi.fn()},write:vi.fn(),end:vi.fn()})
    client.exec=vi.fn((_cmd,ready)=>ready(null,stream))
    const opened=sessions.operation(id,'logs',{id:container,lines:100,token})
    sessions.write(id,'echo')
    await vi.waitFor(()=>expect(stream.write).toHaveBeenCalledWith(JSON.stringify({id:container,lines:100})+'\n'))
    expect(client.exec.mock.calls[0][0]).toContain('"--follow"')
    stream.emit('data',Buffer.from('1hello'))
    await expect(opened).resolves.toEqual({...snapshot,following:true})
    await vi.waitFor(()=>expect(events).toContainEqual({type:'managed-log',id,token,text:'hello'}))
    await sessions.operation(id,'stopManagedLog',{token})
    expect(stream.end).toHaveBeenCalledOnce()
    expect(client.channel.write).toHaveBeenCalledOnce()
  }finally{sessions.closeAll();run.mockRestore()}
})

it('streams Supervisor logs on an independent channel across terminal input and lock', async()=>{
  const ops=await import('../src/main/operations')
  const {EventEmitter}=await import('node:events')
  const run=vi.spyOn(ops,'runOperation').mockResolvedValue([{name:'web',state:'RUNNING',config:'web.conf',logs:{stdout:'/var/log/web.log',stderr:''}}])
  const events:SshEvent[]=[]
  const sessions=new SshSessions(event=>events.push(event),async()=>true)
  const id=sessions.create(host)
  const token='01234567-89ab-cdef-0123-456789abcdef'
  const guard=vi.mocked(terminalAccount.foregroundShellUid)
  try{
    sessions.connect(id,{})
    const client=mocks.clients[0]
    await vi.waitFor(()=>expect(client.channel.listenerCount('data')).toBeGreaterThan(0))
    guard.mockResolvedValue('0')
    expect(await sessions.operation(id,'supervisorServices',undefined)).toEqual([{name:'web',state:'RUNNING',config:'web.conf'}])
    const stream=Object.assign(new EventEmitter(),{stderr:{resume:vi.fn()},write:vi.fn(),end:vi.fn()})
    client.exec=vi.fn((_cmd,ready)=>ready(null,stream))
    const request={process:'web',stream:'stdout',token,logFile:'/tmp/ignored'}
    const opened=sessions.operation(id,'supervisorLog',request)
    sessions.write(id,'wget')
    await vi.waitFor(()=>expect(stream.write).toHaveBeenCalledWith('"/var/log/web.log"\n'))
    expect(client.exec.mock.calls[0][0]).toContain('"-F"')
    stream.emit('data',Buffer.from('1'))
    await expect(opened).resolves.toEqual({following:true})
    sessions.write(id,' example.test\r')
    const bytes=Buffer.from('新日志\n')
    stream.emit('data',bytes.subarray(0,1))
    stream.emit('data',bytes.subarray(1))
    await vi.waitFor(()=>expect(events).toContainEqual({type:'managed-log',id,token,text:'新日志\n'}))
    expect(client.channel.write.mock.calls.map(([data]:[string])=>data)).toEqual(['wget',' example.test\r'])
    await sessions.operation(id,'stopManagedLog',{token:'stale'})
    expect(stream.end).not.toHaveBeenCalled()
    sessions.lock()
    expect(stream.end).toHaveBeenCalledOnce()
    stream.emit('data',Buffer.from('late'))
    expect(events.filter(e=>e.type==='managed-log')).toHaveLength(1)
  } finally {sessions.closeAll();run.mockRestore()}
})

it('keeps independent Supervisor reads active and defers privileged fallback during shell input',async()=>{
  const ops=await import('../src/main/operations')
  const run=vi.spyOn(ops,'runOperation').mockResolvedValue('log')
  const sessions=new SshSessions(()=>{},async()=>true)
  const id=sessions.create(host)
  const request={process:'web',stream:'stdout'}
  try{
    sessions.connect(id,{})
    const client=mocks.clients[0]
    await vi.waitFor(()=>expect(client.channel.listenerCount('data')).toBeGreaterThan(0))
    const guard=vi.mocked(terminalAccount.foregroundShellUid)
    guard.mockResolvedValue('0')
    const pending=sessions.operation(id,'supervisorLog',request)
    sessions.write(id,'wget')
    await expect(pending).resolves.toBe('log')
    run.mockRejectedValue(new Error('Permission denied'))
    await expect(sessions.operation(id,'supervisorLog',request)).resolves.toBeNull()
    guard.mockResolvedValueOnce('busy')
    await expect(sessions.operation(id,'supervisorLog',request)).resolves.toBeNull()
    expect(client.channel.write).toHaveBeenCalledOnce()
    guard.mockRejectedValueOnce(new Error('嵌套 SSH'))
    await expect(sessions.operation(id,'supervisorLog',request)).rejects.toThrow('嵌套 SSH')
  } finally {sessions.closeAll();run.mockRestore()}
})

it('keeps sampling on the login connection while typing during the foreground check', async () => {
  const ops=await import('../src/main/operations')
  const snapshot={cpu:{cores:2,total:220,idle:100},memory:{total:1024,used:300},network:{time:1,defaultName:'',interfaces:[]},disks:[]}
  const run=vi.spyOn(ops,'runOperation').mockResolvedValue(snapshot)
  const sessions=new SshSessions(()=>{},async()=>true)
  const id=sessions.create(host)
  try {
    sessions.connect(id,{})
    const client=mocks.clients[0]
    await vi.waitFor(()=>expect(client.channel.listenerCount('data')).toBeGreaterThan(0))
    const guard=vi.mocked(terminalAccount.foregroundShellUid)
    const first=sessions.operation(id,'performance',undefined)
    sessions.write(id,'cat /etc/s')
    await expect(first).resolves.toEqual(snapshot)
    guard.mockResolvedValueOnce('busy')
    const second=sessions.operation(id,'performance',undefined)
    sessions.write(id,'hells\r')
    await expect(second).resolves.toEqual(snapshot)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledWith(client,'performance',undefined,expect.any(AbortSignal))
    expect(client.channel.write.mock.calls.map(([data]:[string])=>data)).toEqual(['cat /etc/s','hells\r'])
    const pending=sessions.operation(id,'performance',undefined)
    sessions.close(id)
    await expect(pending).rejects.toThrow()
    expect(run).toHaveBeenCalledTimes(2)
  } finally { sessions.closeAll(); run.mockRestore() }
})

it('blocks nested SSH management at dispatch and allows the next request after exit', async () => {
  const ops=await import('../src/main/operations')
  const run=vi.spyOn(ops,'runOperation').mockResolvedValue([])
  const sessions=new SshSessions(()=>{},async()=>true,async()=>{},()=>({read:()=>'',save:()=>{},clear:()=>{}}))
  const id=sessions.create(host)
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    const guard=vi.mocked(terminalAccount.foregroundShellUid)
    guard.mockRejectedValue(new Error('终端正在使用嵌套 SSH'))
    await expect(sessions.operation(id,'performance',undefined)).rejects.toThrow('嵌套 SSH')
    await expect(sessions.operation(id,'apply',{})).rejects.toThrow('嵌套 SSH')
    await expect(sessions.listLinuxUsers(id)).rejects.toThrow('嵌套 SSH')
    await expect(sessions.removeLinuxUser(id,{username:'old',uid:1002,home:'/home/old',status:'ok'},true)).rejects.toThrow('嵌套 SSH')
    expect(run).not.toHaveBeenCalled()
    expect(mocks.clients[0].channel.write).not.toHaveBeenCalled()
    sessions.write(id,'exit\r')
    guard.mockResolvedValue('1001')
    await expect(sessions.operation(id,'mounts',undefined)).resolves.toEqual([])
    expect(run).toHaveBeenCalledOnce()
  } finally { sessions.closeAll(); run.mockRestore() }
})

it('allows software inventory without root and checks the foreground UID again before changing packages', async () => {
  const ops=await import('../src/main/operations')
  const inventory={manager:'apt' as const,products:{nginx:{nginx:'1.2'},docker:{},mysql:{},postgresql:{},redis:{},supervisor:{}}}
  const query=vi.spyOn(ops,'runOperation').mockResolvedValue(inventory)
  const probe=vi.mocked(terminalAccount.foregroundShellUid)
  const sessions=new SshSessions(()=>{},async()=>true)
  const id=sessions.create(host)
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    const channel=mocks.clients[0].channel
    channel.emit('data',Buffer.from('root# '))
    await expect(sessions.operation(id,'softwareInventory',undefined)).resolves.toMatchObject({terminalRoot:false})
    await expect(sessions.operation(id,'softwareInstall',{})).rejects.toThrow('切换到 root')
    await expect(sessions.operation(id,'softwareRemove',{})).rejects.toThrow('切换到 root')
    await expect(sessions.operation(id,'writeSupervisorConfig',{})).rejects.toThrow('切换到 root')
    await expect(sessions.operation(id,'updateSupervisorConfig',{})).rejects.toThrow('切换到 root')
    await expect(sessions.operation(id,'supervisorProcessAction',{process:'web',action:'stop'})).rejects.toThrow('切换到 root')
    await expect(sessions.operation(id,'dockerContainerAction',{id:'a'.repeat(64),action:'stop'})).rejects.toThrow('切换到 root')
    expect(query).toHaveBeenCalledTimes(1)
    const selection={product:'nginx',manager:'apt',packages:{nginx:'1.2'}}
    probe.mockResolvedValueOnce('0').mockResolvedValueOnce('1001')
    await expect(sessions.operation(id,'softwareRemove',selection)).rejects.toThrow('切换到 root')
    expect(channel.write).not.toHaveBeenCalled()
    probe.mockResolvedValue('0')
    await expect(sessions.operation(id,'softwareInventory',undefined)).resolves.toMatchObject({terminalRoot:true})
    await expect(sessions.operation(id,'softwareRemove',selection)).resolves.toEqual({submitted:true})
    expect(channel.write).toHaveBeenCalledWith(expect.stringMatching(/^\/usr\/bin\/apt-get /),expect.any(Function))
  } finally { sessions.closeAll();query.mockRestore() }
})

it.each([0,100])('runs a direct-root Supervisor install outside the PTY and reports exit %i', async code=>{
  const ops=await import('../src/main/operations')
  const {PassThrough}=await import('node:stream')
  const choice={name:'supervisor',version:'4.2.5-1ubuntu0.1',action:'install' as const,preferred:true,packages:{supervisor:'4.2.5-1ubuntu0.1'}}
  const query=vi.spyOn(ops,'runOperation').mockResolvedValue({manager:'apt',installed:{},choices:[choice],reason:''})
  vi.mocked(terminalAccount.foregroundShellUid).mockResolvedValue('0')
  const events:SshEvent[]=[]
  const sessions=new SshSessions(event=>events.push(event),async()=>true)
  const id=sessions.create({...host,username:'root'})
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    const client=mocks.clients[0], stream=new PassThrough()
    const end=vi.spyOn(stream,'end').mockImplementation(()=>stream)
    Object.assign(stream,{stderr:new PassThrough()})
    client.exec=vi.fn((_cmd,ready)=>ready(null,stream))
    const done=sessions.operation(id,'softwareInstall',{product:'supervisor',manager:'apt',choice})
    await vi.waitFor(()=>expect(end).toHaveBeenCalledOnce())
    expect(end.mock.calls[0][0]).toContain('install_official(**json.loads(')
    stream.write('Processing supervisor')
    expect(events).toContainEqual({id,type:'software-install-output',text:'Processing supervisor'})
    stream.emit('close',code)
    if(code)await expect(done).rejects.toThrow('100')
    else await expect(done).resolves.toEqual({installed:true})
    expect(client.channel.write).not.toHaveBeenCalled()
  } finally {sessions.closeAll();query.mockRestore()}
})

it('binds tuning to the SSH login and requires a foreground root shell for changes', async () => {
  const ops=await import('../src/main/operations')
  const query=vi.spyOn(ops,'runOperation').mockResolvedValue('fixture')
  const sessions=new SshSessions(()=>{},async()=>true)
  const id=sessions.create(host)
  try {
    sessions.connect(id,{})
    await vi.waitFor(()=>expect(mocks.clients[0]?.channel.listenerCount('data')).toBeGreaterThan(0))
    await sessions.operation(id,'tuningLimits',{login:'different',unit:''})
    expect(query).toHaveBeenCalledWith(mocks.clients[0],'tuningLimits',{login:host.username,unit:''},expect.any(AbortSignal))
    await expect(sessions.operation(id,'applyTuning',{setting:'nofile'})).rejects.toThrow('root')
    vi.mocked(terminalAccount.foregroundShellUid).mockRejectedValue(new Error('嵌套 SSH'))
    await expect(sessions.operation(id,'tuning',undefined)).rejects.toThrow('嵌套 SSH')
    expect(query).toHaveBeenCalledOnce()
  } finally { sessions.closeAll();query.mockRestore() }
})
