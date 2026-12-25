import { it, expect, vi } from 'vitest'
import { Duplex } from 'node:stream'
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto'
import { AgentProtocol, Client, Server, utils, type ConnectConfig } from 'ssh2'
import type { Socket } from 'node:net'
import { authenticateSshPort, probeSshPort } from '../src/main/sshPortMigration'
import {verifyLogin, RdpElevation, elevationPayload} from '../src/main/rdpLogin'
import {sudoNamespace,sudoSigningData} from '../src/main/sudoAgent'
import { FidoAgent, type HardwareIdentity } from '../src/main/fidoAgent'
import { SshSessions } from '../src/main/ssh'
import { readGatewayFingerprint } from '../src/main/rdpGateway'
import type { SshEvent } from '../src/shared/ssh'
function pair(dropServer=()=>false){let a:Duplex,b:Duplex;a=new Duplex({read(){},write(chunk,_encoding,done){setImmediate(()=>{b.push(Buffer.from(chunk));done()})},final(done){b.push(null);done()}});b=new Duplex({read(){},write(chunk,_encoding,done){setImmediate(()=>{if(!dropServer())a.push(Buffer.from(chunk));done()})},final(done){a.push(null);done()}});return [a,b]}
it('reads the RDP gateway host fingerprint without attempting authentication',async()=>{
 const [clientSocket,serverSocket]=pair()
 const host=utils.generateKeyPairSync('ed25519')
 const parsed=utils.parseKey(host.private)
 if(parsed instanceof Error)throw parsed
 const authentication=vi.fn()
 const server=new Server({hostKeys:[host.private]},connection=>{
  connection.on('error',()=>{}).on('authentication',authentication)
 })
 server.injectSocket(serverSocket as Socket)
 const connect=Client.prototype.connect
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,config){
  return connect.call(this,{...config,sock:clientSocket})
 })
 try {
  const actual=await readGatewayFingerprint('gateway.test',22289,new AbortController().signal)
  expect(actual).toBe('SHA256:'+createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/,''))
  expect(authentication).not.toHaveBeenCalled()
 } finally {spy.mockRestore();clientSocket.destroy();serverSocket.destroy()}
})
it.each(['password','key','encrypted-key','bad-password'])('negotiates real SSH protocol with %s entirely in memory',async(mode)=>{
 const [clientSocket,serverSocket]=pair()
 const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}})
 const passphrase='test-key-passphrase'
 const clientKeys=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem',...(mode==='encrypted-key'?{cipher:'aes-256-cbc',passphrase}:{})},publicKeyEncoding:{type:'pkcs1',format:'pem'}})
 const parsed=utils.parseKey(clientKeys.privateKey,mode==='encrypted-key'?passphrase:undefined)
 if(parsed instanceof Error || Array.isArray(parsed))throw Error('test key parse failed')
 const windows:number[][]=[]
 const server=new Server({hostKeys:[privateKey]},connection=>{
  connection.on('error',()=>{})
  connection.on('authentication',ctx=>{if(ctx.method==='password'&&ctx.username==='qa-user'&&ctx.password==='unit-test-only')ctx.accept();else if(ctx.method==='publickey'&&ctx.username==='qa-user'&&ctx.key.data.equals(parsed.getPublicSSH())&&(!ctx.signature||parsed.verify(ctx.blob!,ctx.signature,ctx.hashAlgo)===true))ctx.accept();else ctx.reject()})
  connection.on('ready',()=>connection.on('session',accept=>{const session=accept();session.on('pty',(ok,_no,info)=>{windows.push([info.cols,info.rows]);ok?.()});session.on('window-change',(ok,_no,info)=>{windows.push([info.cols,info.rows]);ok?.()});session.on('shell',acceptShell=>{const channel=acceptShell();channel.write('\x1b[32mSSH 测试\x1b[0m\r\n');channel.on('data',(data:Buffer)=>channel.write(data))})}))
 })
 server.injectSocket(serverSocket as Socket)
 const realConnect=Client.prototype.connect
 let retainedPEM:Buffer|undefined
 const keyPrototype=Object.getPrototypeOf(parsed)
 const ownPEM=keyPrototype.ownPrivatePEM
 const trackPEM=vi.spyOn(keyPrototype,'ownPrivatePEM').mockImplementation(function(this:{getPrivatePEM():Buffer}){
  const clear=ownPEM.call(this)
  retainedPEM=this.getPrivatePEM()
  return clear
 })
 let retainedPassword: Buffer | undefined
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,config:ConnectConfig){
  const result=realConnect.call(this,{...config,sock:clientSocket})
  retainedPassword=(this as unknown as {config:{password?:Buffer}}).config.password
  return result
 })
 const events:SshEvent[]=[]
 const sessions=new SshSessions(e=>events.push(e),async()=>true)
 const id=sessions.create({id:'protocol',name:'memory-only',address:'198.51.100.7',port:22,username:'qa-user',auth:mode==='key'||mode==='encrypted-key'?'key':'password',tags:[],group:'',favorite:false,note:''})
 try{
  const keyBuffer=mode==='key'||mode==='encrypted-key'?Buffer.from(clientKeys.privateKey):undefined
  sessions.resize(id,120,40);sessions.connect(id,{password:mode==='bad-password'?'wrong-test-password':'unit-test-only',passphrase:mode==='encrypted-key'?passphrase:undefined},keyBuffer);keyBuffer?.fill(0)
  if(mode==='bad-password'){await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='error')).toBe(true));expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(false);expect(retainedPassword).toEqual(Buffer.alloc(retainedPassword!.length));return}
  await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(true),{timeout:10000})
  if (mode==='password') expect(retainedPassword).toEqual(Buffer.alloc(retainedPassword!.length))
  if(mode==='key'||mode==='encrypted-key'){expect(retainedPEM).toBeInstanceOf(Buffer);expect(retainedPEM).toEqual(Buffer.alloc(retainedPEM!.length))}
  sessions.lock()
  const output=()=>Buffer.concat(events.filter((e):e is Extract<SshEvent,{type:'data'}>=>e.type==='data').map(e=>Buffer.from(e.data,'base64'))).toString('utf8')
  await vi.waitFor(()=>expect(output()).toContain('SSH 测试'))
  sessions.write(id,'中文输入\r');await vi.waitFor(()=>expect(output()).toContain('中文输入'))
  sessions.resize(id,90,30);await vi.waitFor(()=>expect(windows).toContainEqual([90,30]))
  expect(windows).toContainEqual([120,40])
 }finally{sessions.closeAll();trackPEM.mockRestore();spy.mockRestore();clientSocket.destroy();serverSocket.destroy();server.close()}
},15000)

it('keeps an idle SSH connection usable and reports a silently blackholed transport',async()=>{
 let drop=false
 const [clientSocket,serverSocket]=pair(()=>drop)
 const keys=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'pkcs1',format:'pem'}})
 const server=new Server({hostKeys:[keys.privateKey]},connection=>{
  connection.on('error',()=>{});connection.on('authentication',ctx=>ctx.method==='password'?ctx.accept():ctx.reject())
  connection.on('ready',()=>connection.on('session',accept=>{const session=accept();session.on('pty',ok=>ok?.());session.on('shell',acceptShell=>{const channel=acceptShell();channel.on('data',(data:Buffer)=>channel.write(data))})}))
 })
 server.injectSocket(serverSocket as Socket)
 const realConnect=Client.prototype.connect
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,config:ConnectConfig){return realConnect.call(this,{...config,sock:clientSocket,keepaliveInterval:30,keepaliveCountMax:3})})
 const events:SshEvent[]=[],sessions=new SshSessions(e=>events.push(e),async()=>true)
 const id=sessions.create({id:'idle-fixture',name:'idle fixture',address:'127.0.0.1',port:22,username:'fixture',auth:'password',tags:[],group:'',favorite:false,note:''})
 try{
  sessions.connect(id,{password:'fixture-only'})
  await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='connected')).toBe(true),{timeout:3000,interval:10})
  await new Promise(resolve=>setTimeout(resolve,180))
  expect(events.filter(e=>e.type==='state').at(-1)).toMatchObject({state:'connected'})
  sessions.write(id,'after idle\r')
  await vi.waitFor(()=>expect(events.filter((e):e is Extract<SshEvent,{type:'data'}>=>e.type==='data').some(e=>Buffer.from(e.data,'base64').toString().includes('after idle'))).toBe(true),{timeout:1000,interval:10})
  drop=true
  await vi.waitFor(()=>expect(events.filter(e=>e.type==='state').at(-1)).toMatchObject({state:'error'}),{timeout:2000,interval:10})
  expect(sessions.hasActive()).toBe(false)
 }finally{sessions.closeAll();spy.mockRestore();clientSocket.destroy();serverSocket.destroy();server.close()}
},10000)

it.each([['terminal',false,'local'],['sftp',false,'local'],['terminal',true,'local'],['sftp',true,'local'],
 ['terminal',true,'mac'],['terminal',true,'mac','standby'],['terminal',true,'mac','no-forward'],
 ['terminal',false,'mac'],['sftp',false,'mac'],['terminal',true,'mac','retry'],['sftp',true,'mac','retry'],
 ['sftp',true,'mac'],['terminal',false,'smartcard'],['sftp',false,'smartcard'],
 ['terminal',true,'mac','verify'],['terminal',true,'smartcard'],['sftp',true,'smartcard'],['terminal',true,'mac','cancel'],['terminal',true,'mac','mismatch']
 ] as const)('authenticates %s with verify-required=%s via %s %s',async(mode,requireUV,route,check?:string)=>{
 const [local,remote]=pair()
 const rp='ssh:integration-test', algorithm='sk-ssh-ed25519@openssh.com'
 const user=generateKeyPairSync('ed25519')
 const hostKey=route==='smartcard'&&mode==='sftp'?utils.generateKeyPairSync('ecdsa',{bits:256}).private:
  route==='mac'&&mode==='sftp'?utils.generateKeyPairSync('rsa',{bits:2048}).private:utils.generateKeyPairSync('ed25519').private
 const field=(value:Buffer)=>{const length=Buffer.alloc(4);length.writeUInt32BE(value.length);return Buffer.concat([length,value])}
 const blob=Buffer.concat([field(Buffer.from(algorithm)),field(Buffer.from(user.publicKey.export({format:'jwk'}).x!,'base64url')),field(Buffer.from(rp))])
 const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest()
 const pinAttempts:(string|undefined)[]=[]
 let trusted=false,accepted=false,forwarded=false
 const approvals=new RdpElevation(), scope={}
 let terminalAgent:FidoAgent|undefined
 const server=new Server({hostKeys:[hostKey]},connection=>{
  connection.on('error',()=>{})
  connection.on('authentication',ctx=>{
   if(ctx.method!=='publickey'||!ctx.key.data.equals(blob)||ctx.username!=='test'){ctx.reject();return}
   if(!ctx.signature){ctx.accept();return}
   const flagsCounter=ctx.signature.subarray(64)
   const bytes=Buffer.concat([hash(rp),flagsCounter,hash(ctx.blob!)])
   accepted=(requireUV?flagsCounter[0]===5:flagsCounter[0]===1)&&verify(null,bytes,user.publicKey,ctx.signature.subarray(0,64))
   if(accepted)ctx.accept();else ctx.reject(['publickey'])
  })
  connection.on('ready',()=>connection.on('session',accept=>{
   const channel=accept()
   channel.on('auth-agent',(ok,deny)=>{if(check==='no-forward'){deny?.();return}forwarded=true;ok?.()})
   channel.on('pty',ok=>ok?.());channel.on('shell',ok=>ok())
   channel.on('sftp',ok=>ok())
  }))
 })
 server.injectSocket(remote as Socket)
 const connect=Client.prototype.connect
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,cfg:ConnectConfig){
  if(cfg.agent instanceof FidoAgent)terminalAgent=cfg.agent
  return connect.call(this,{...cfg,sock:local})
 })
 const events:SshEvent[]=[]
 const sessions=new SshSessions(event=>{
  events.push(event)
  if(event.type==='fido-pin'){expect(trusted).toBe(true);sessions.submitPin(event.id,'test-pin')}
 },async()=>{trusted=true;return true})
 const id=sessions.create({id:'sk-test',address:'localhost',name:'test',port:22,username:'test',auth:'key',group:'',tags:[],favorite:false,note:''},mode)
 try{
  const selected:HardwareIdentity={touchOnly:true,publicKey:algorithm+' '+blob.toString('base64'),async sign(pin,challenge,signal,touch){
   expect(trusted).toBe(true);expect(signal.aborted).toBe(false);pinAttempts.push(pin);touch()
   const flagsCounter=Buffer.from([pin?5:1,0,0,0,1])
   return Buffer.concat([sign(null,Buffer.concat([hash(rp),flagsCounter,Buffer.from(challenge,'base64')]),user.privateKey),flagsCounter])
  }}
  const match=vi.fn(async()=>{expect(trusted).toBe(true);return selected})
  if(route==='mac'){
   const loginIdentity:HardwareIdentity={
    publicKey:selected.publicKey,remoteRoute:route,remoteMessage:'远程授权',sign:async()=>{throw Error('local signing forbidden')},
    remoteLogin:async(request,data,signal,retry)=>{
     expect(retry).toBe(pinAttempts.length===1)
     expect(request.route).toBe(route)
     expect(request.mode).toBe(mode)
     const packet=Buffer.from(JSON.stringify(request)).toString('base64')
     const checked=approvals.resolve(scope,packet,{}).group[0]
     expect(checked.data.equals(data)).toBe(true)
     expect(verifyLogin(request,{[checked.endpoint]:checked.fingerprint}).trusted).toBe(true)
     expect(()=>verifyLogin(request,{[checked.endpoint]:'changed'})).toThrow()
     expect(()=>verifyLogin({...request,session:Buffer.alloc(32).toString('base64')},{})).toThrow()
     expect(()=>verifyLogin({...request,username:'bad\nname'},{})).toThrow()
     approvals.remember(scope,request)
     return await selected.sign(requireUV&&(check!=='retry'||retry)?'test-pin':undefined,checked.challenge,signal,()=>{})
    },
    remoteSudo:async(request,data,signal)=>{
     const packet=elevationPayload(request,data)
     const approval=approvals.resolve(scope,packet,{})
     expect(approval.elevation).toBe(true)
     expect(approval.group[0].data).toEqual(data)
     expect(approval.group[0].request.publicKey).toBe(selected.publicKey)
     return selected.sign('test-pin',approval.group[0].challenge,signal,()=>{})
    }
   }
   if(check && check!=='standby' && check!=='no-forward' && check!=='retry'){
    const parsed=utils.parseKey(hostKey)
    if(parsed instanceof Error||Array.isArray(parsed))throw Error('fixture')
    const host={id:'test',address:'localhost',name:'test',port:22,username:'root',auth:'password' as const,group:'',tags:[],favorite:false,note:''}
    const wrongKey=vi.fn(async()=>{throw Error('wrong key')})
    const choose=vi.fn(async()=>{
     if(check==='cancel')throw Error('已取消 YubiKey 操作')
     trusted=true
     return loginIdentity
    })
    const agent=new FidoAgent({...loginIdentity,publicKey:'placeholder AAAA',remoteLogin:wrongKey,remoteSelect:async request=>{
     expect(request.username).toBe('test')
     expect(request.mode).toBe('terminal')
     expect(request.port).toBe(22)
     expect(request.hostKey).toBe(parsed.getPublicSSH().toString('base64'))
     return choose()
    }},()=>{throw Error('unexpected PIN')},()=>{})
    const auth=authenticateSshPort(host,22,'test',check==='mismatch'?Buffer.from('different'):parsed.getPublicSSH(),agent,new AbortController().signal)
    if(check==='verify')await expect(auth).resolves.toBeUndefined()
    else await expect(auth).rejects.toThrow(check==='cancel'?'取消':'指纹')
    expect(accepted).toBe(check==='verify')
    expect(wrongKey).not.toHaveBeenCalled()
    expect(choose).toHaveBeenCalledTimes(check==='mismatch'?0:1)
    return
   }
   const remoteSelect=vi.fn(async()=>loginIdentity)
   const multi=check==='standby'||(check==='retry'&&mode==='terminal')
   sessions.connect(id,{},undefined,multi?{
    ...loginIdentity,publicKey:'placeholder AAAA',remoteSelect,
    remoteSudo:async()=>{throw Error('unmatched key')}
   }:loginIdentity)
   await vi.waitFor(()=>expect(['error','connected']).toContain(events.filter(e=>e.type==='state').at(-1)?.state))
   expect(events.filter(e=>e.type==='state').at(-1)).toMatchObject({state:'connected'})
   expect(events.some(e=>e.type==='fido-pin')).toBe(false)
   expect(accepted).toBe(true)
   expect(remoteSelect).toHaveBeenCalledTimes(multi?1:0)
   expect(pinAttempts).toEqual(check==='retry'?[undefined,'test-pin']:[requireUV?'test-pin':undefined])
   const loginAttempts=pinAttempts.length
   expect(forwarded).toBe(route==='mac' && mode==='terminal' && check!=='no-forward')
   expect(events.some(e=>e.type==='elevation-unavailable')).toBe(check==='no-forward')
   if(forwarded){
    const parsed=utils.parseKey(hostKey)
    if(parsed instanceof Error||Array.isArray(parsed))throw Error('fixture')
    const ns=sudoNamespace(parsed.getPublicSSH(),'test')
    const agent=new AgentProtocol(true)
    terminalAgent!.getStream!((err,stream)=>{if(err)throw err;agent.pipe(stream!).pipe(agent)})
    const request=(data:Buffer)=>new Promise<Buffer>((resolve,reject)=>{
     agent.sign(blob,data,{},(error,sig)=>error?reject(error):resolve(sig!))
    })
    await expect(request(sudoSigningData('wrong-host',Buffer.alloc(64)))).rejects.toThrow()
    expect(events.filter(e=>e.type==='elevation')).toHaveLength(0)
    for(let i=1;i<=3;i++){
     const input=sudoSigningData(ns,Buffer.alloc(64,i))
     const signature=await request(input)
     expect(verify(null,Buffer.concat([hash(rp),Buffer.from([5,0,0,0,1]),hash(input)]),user.publicKey,signature)).toBe(true)
    }
    expect(events.filter(e=>e.type==='elevation').map(e=>e.stage)).toEqual(['insert','closed','insert','closed','insert','closed'])
    expect(pinAttempts.slice(loginAttempts)).toEqual(['test-pin','test-pin','test-pin'])
    await expect(request(sudoSigningData(ns,Buffer.alloc(64,1)))).rejects.toThrow()
    expect(pinAttempts).toHaveLength(loginAttempts+3)
    agent.destroy()
   }
   if(mode==='sftp')expect(await sessions.getSftp(id)).toBeTruthy()
   return
  }
  // Shared reader signatures use the same interactive PIN and SSH agent
  // as console devices. Only the client path above can request Mac approval.
  sessions.connect(id,{},undefined,{publicKey:'placeholder AAAA',sudo:route==='smartcard',select:match,sign:async()=>{throw Error('absent key')}})
  await vi.waitFor(()=>expect(events.filter(e=>e.type==='state').at(-1)).toMatchObject({state:'connected'}),{timeout:2500})
  expect(match).toHaveBeenCalledTimes(1)
  expect(forwarded).toBe(route==='smartcard'&&mode==='terminal')
  expect(accepted).toBe(true)
  const stages=events.filter(e=>e.type==='state').map(e=>e.message)
  expect(stages.filter(s=>s.includes('插入'))).toEqual(['等待插入 YubiKey'])
  expect(stages.indexOf('等待触摸 YubiKey')).toBeGreaterThan(stages.indexOf('等待插入 YubiKey'))
  expect(pinAttempts).toEqual(requireUV?[undefined,'test-pin']:[undefined])
  expect(events.filter(e=>e.type==='fido-pin')).toHaveLength(requireUV?1:0)
  if(mode==='sftp')expect(await sessions.getSftp(id)).toBeTruthy()
 }finally{sessions.closeAll();spy.mockRestore();local.destroy();remote.destroy();server.close()}
})

it.each(['accepted','wrong-host','wrong-account','signed-login','software-login','password-login','signature-denied','partial','key-disabled','pin','untrusted'])('checks the new SSH port before cutover: %s',async(mode)=>{
 const [local,remote]=pair()
 const hostKey=utils.generateKeyPairSync('ed25519')
 const parsed=utils.parseKey(hostKey.public)
 if (parsed instanceof Error || Array.isArray(parsed)) throw Error('invalid fixture')
 const userKey=utils.generateKeyPairSync('ed25519')
 let signed=false
 const server=new Server({hostKeys:[hostKey.private]},connection=>{
  connection.on('error',()=>{})
  connection.on('authentication',ctx=>{
   if (mode==='password-login' && ctx.method==='password' && ctx.username==='devops' && ctx.password==='test-only') return ctx.accept()
   if (ctx.method==='publickey' && ctx.username==='devops') {
    if(mode==='key-disabled')return ctx.reject(['password'])
    signed=Boolean(ctx.signature)
    if(signed && mode==='partial')return ctx.reject(['password'],true)
    if (signed && mode==='signature-denied') ctx.reject(['publickey'])
    else ctx.accept()
   } else ctx.reject(['publickey'])
  })
 })
 server.injectSocket(remote as Socket)
 const connect=Client.prototype.connect
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,cfg:ConnectConfig){
  expect(cfg.port).toBe(32222)
  return connect.call(this,{...cfg,sock:local})
 })
 try {
  const host={id:'lab',name:'lab',address:'localhost',port:22,username:'root',auth:'password' as const,group:'',tags:[],favorite:false,note:''}
  if(mode==='password-login'){
    await authenticateSshPort(host,32222,'devops',parsed.getPublicSSH(),{password:'test-only'},new AbortController().signal)
    return
  }
  if(mode==='software-login'){
    await authenticateSshPort(host,32222,'devops',parsed.getPublicSSH(),{privateKey:userKey.private},new AbortController().signal)
    expect(signed).toBe(true)
    return
  }
  if(['signed-login','signature-denied','partial','pin','untrusted'].includes(mode)){
    const agent=new FidoAgent({publicKey:userKey.public,touchOnly:true,sign:async()=>{
      if(mode==='pin')throw new Error('FIDO2 PIN 错误')
      if(mode==='untrusted')throw new Error('private fixture text')
      return Buffer.alloc(64,5)
    }},()=>{},()=>{})
    const login=authenticateSshPort(host,32222,'devops',parsed.getPublicSSH(),agent,new AbortController().signal)
    if(mode==='signed-login')await expect(login).resolves.toBeUndefined()
    else if(mode==='partial')await expect(login).rejects.toThrow('额外认证')
    else if(mode==='pin')await expect(login).rejects.toThrow('FIDO2 PIN 错误')
    else if(mode==='untrusted')await expect(login).rejects.toThrow(/^YubiKey 验证未完成，请检查设备和授权状态$/)
    else await expect(login).rejects.toThrow('YubiKey 已签名')
    expect(signed).toBe(!['pin','untrusted'].includes(mode))
    return
  }
  const result=probeSshPort(host,32222,mode==='wrong-account'?'other':'devops',userKey.public,mode==='wrong-host'?Buffer.from('other'):parsed.getPublicSSH())
  if (mode==='accepted') await expect(result).resolves.toBeUndefined()
  else await expect(result).rejects.toThrow(mode==='wrong-host'?'指纹':mode==='key-disabled'?'不支持公钥':'未确认公钥')
  expect(signed).toBe(false)
 } finally {spy.mockRestore();local.destroy();remote.destroy();server.close()}
})

it.each(['terminal','sftp'] as const)('stops after the single software key is refused on the verified %s transport',async mode=>{
 const [clientSocket,serverSocket]=pair()
 const host=utils.generateKeyPairSync('ed25519')
 const first=utils.generateKeyPairSync('ed25519')
 const second=utils.generateKeyPairSync('ed25519',{cipher:'aes256-cbc',passphrase:'test',rounds:1})
 const accepted=utils.parseKey(second.private,'test')
 if(accepted instanceof Error)throw accepted
 const offered:boolean[]=[]
 const server=new Server({hostKeys:[host.private]},connection=>{
  connection.on('error',()=>{}).on('authentication',ctx=>{
   if(ctx.method!=='publickey'||ctx.username!=='test')return ctx.reject()
   const match=ctx.key.data.equals(accepted.getPublicSSH())
   if(!ctx.signature)offered.push(match)
   if(match && (!ctx.signature||accepted.verify(ctx.blob!,ctx.signature,ctx.hashAlgo)===true))ctx.accept()
   else ctx.reject(['publickey'])
  })
  connection.on('ready',()=>connection.on('session',accept=>{
   const session=accept()
   session.on('pty',ok=>ok?.()).on('shell',open=>open())
  }))
 })
 server.injectSocket(serverSocket as Socket)
 const events:SshEvent[]=[],verifyHost=vi.fn(async()=>true)
 const stored:string[]=[]
 const sessions=new SshSessions(event=>events.push(event),verifyHost,undefined,undefined,undefined,undefined,{
  storeElevationKey:(_,pem)=>{stored.push(createHash('sha256').update(pem).digest('hex'))},
  clearElevationKey:vi.fn(),assertUnlocked:vi.fn(),withElevationKey:vi.fn()
 })
 const id=sessions.create({id:'memory',name:'test',address:'192.0.2.1',port:22,username:'test',auth:'key',tags:[],group:'',favorite:false,note:''},mode)
 const connect=Client.prototype.connect
 const spy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,cfg:ConnectConfig){
   return connect.call(this,{...cfg,sock:clientSocket})
 })
 try{
  sessions.connect(id,{},Buffer.from(first.private))
  await vi.waitFor(()=>expect(events.some(e=>e.type==='state'&&e.state==='error')).toBe(true),{timeout:3000})
  expect(offered).toEqual([false])
  expect(verifyHost).toHaveBeenCalledOnce()
  expect(stored).toHaveLength(mode==='terminal'?1:0)
 }finally{spy.mockRestore();sessions.closeAll();clientSocket.destroy();serverSocket.destroy();server.close()}
})
