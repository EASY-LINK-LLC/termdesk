import {describe,it,expect,vi} from 'vitest'
import {hostSystemKey} from '../src/shared/hostSystem'
import {formatSshCommand} from '../src/shared/sshCommand'
import {parseJump,jumpInput,jumpCredential} from '../src/shared/sshJump'
import {childRoute,forwardSocket,jumpEndpoint} from '../src/main/sshJump'
import type {Host} from '../src/shared/model'
import type {Client} from 'ssh2'
import type {CredentialMeta} from '../src/shared/vault'

describe('SSH hops',()=>{
 const target={username:'devops',address:'127.0.0.1',port:32221}
 it('preserves the Wails IPv6 endpoint in trust records across renderers',()=>{
   const host={address:'2001:db8::1',port:22,username:'qa'} as Host
   const bracketed={...host,address:'[2001:db8::1]'}
   expect(jumpEndpoint(host)).toBe('[2001:db8::1]:22')
   expect(jumpEndpoint(bracketed)).toBe(jumpEndpoint(host))
   expect(childRoute(host,Buffer.from('key'))).toBe(childRoute(bracketed,Buffer.from('key')))
 })
 it('recognizes an interactive destination, including the host library command',()=>{
   expect(parseJump('ssh -p 32221 devops@127.0.0.1','old')).toEqual(target)
   expect(parseJump('ssh devops@127.0.0.1 -p 32221','old')).toEqual(target)
   expect(parseJump(formatSshCommand(target),'old')).toEqual(target)
   expect(parseJump('ssh -p32221 -ldevops 127.0.0.1','old')).toEqual(target)
   expect(parseJump('ssh devops@[::1]','old')).toEqual({...target,address:'::1',port:22})
   expect(parseJump('ssh internal','devops')).toEqual({...target,address:'internal',port:22})
 })
 it('leaves complex commands to the shell',()=>{
   for(const line of ['ssh -A host','ssh -p 0 host','ssh -p 65536 host','ssh host uptime','ssh "$host"','ssh a;b','echo ssh a','ssh -l x y@host','ssh a\nssh b','ssh -J proxy b','ssh -p 22 -p 23 x','ssh -i file host'])expect(parseJump(line,'login')).toBeUndefined()
 })
 it('tracks only a local edit line at a prompt, respects control keys and bracketed paste',()=>{
   const tracker=jumpInput()
   const input=(data:string,prompt=false)=>tracker.read(data,prompt,'old')
   const line='ssh -p 32221 devops@127.0.0.1'
   for(const [i,c] of [...line].entries())input(c,i===0)
   input('a');input('\x7f')
   expect(input('\r')).toEqual(target)
   input('\x1b[200~'+line+'\x1b[201~',true)
   expect(input('\r')).toEqual(target)
   input(line,false);expect(input('\r')).toBeUndefined()
   input(line,true);input('\x03');expect(input('\r')).toBeUndefined()
   input(line,true);input('\x1b[D');expect(input('\r')).toBeUndefined()
 })
 it('only suggests an unambiguous hardware key for the destination account',()=>{
   const key={id:'fido:'+'a'.repeat(64),username:'devops'} as CredentialMeta
   expect(jumpCredential([key],'devops')).toBe(key.id)
   expect(jumpCredential([key,key],'devops')).toBeUndefined()
   expect(jumpCredential([key],'root')).toBeUndefined()
   expect(jumpCredential([{...key,id:'ordinary'}],'devops')).toBeUndefined()
 })
 it('isolates routes by parent, user, ancestry and verified host key',()=>{
   const host=target as Host, key=Buffer.from('fixture')
   const route=childRoute(host,key)
   const saved={...host,id:'jump-'+route+'-fixture'}
   expect(hostSystemKey(saved)).not.toBe(hostSystemKey(host))
   expect(hostSystemKey({...saved,id:'quick-'+saved.id})).toBe(hostSystemKey(saved))
   expect(new Set([route,childRoute({...host,username:'other'},key),childRoute(host,key,route),childRoute(host,Buffer.from('other')),childRoute({...host,port:12345},key)]).size).toBe(5)
 })
 it('requests localhost from the previous hop without falling back after a refusal',async()=>{
   const forwardOut=vi.fn((_ip,_port,_host,_dest,cb)=>cb(Error('fixture')))
   await expect(forwardSocket({forwardOut} as unknown as Client,target.address,target.port)).rejects.toThrow('上一跳')
   expect(forwardOut.mock.calls[0].slice(2,4)).toEqual([target.address,target.port])
 })
})

// Opt-in real OpenSSH. Only the first socket is provided by the test harness.
// The other two loopback endpoints exist solely in the container namespace.
it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('follows a real Linux shell across two forwards, SFTP and performance sampling',async()=>{
 const {spawn,spawnSync}=await import('node:child_process')
 const {Duplex}=await import('node:stream')
 const {Client,utils}=await import('ssh2')
 const {SshSessions}=await import('../src/main/ssh')
 const image=process.env.TERMDESK_ACCOUNT_TEST_IMAGE!
 const fixture=spawnSync('docker',['run','--pull=never','--rm','--network','none','-d','--entrypoint','sleep',image,'90'],{encoding:'utf8'})
 expect(fixture.status,fixture.stderr).toBe(0)
 const container=fixture.stdout.trim()
 const connect=Client.prototype.connect
 const injected=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,cfg:import('ssh2').ConnectConfig){
   if(cfg.sock)return connect.call(this,cfg)
   if(cfg.port!==22221)throw Error('unexpected direct socket')
   const child=spawn('docker',['exec','-i',container,'python3','-c',`import os,socket,select
s=socket.create_connection(('127.0.0.1',22221),5)
s.settimeout(None)
while True:
 for r in select.select([0,s],[],[])[0]:
  data=os.read(0,65536) if r==0 else s.recv(65536)
  if not data: quit()
  if r==0: s.sendall(data)
  else: os.write(1,data)`])
   return connect.call(this,{...cfg,sock:Duplex.from({readable:child.stdout,writable:child.stdin})})
 })
 const states=new Map<string,string>(),prompts=new Set<string>()
 const sessions=new SshSessions(e=>{
   if(e.type==='state')states.set(e.id,e.state)
   if(e.type==='data'&&/[$#] $/.test(Buffer.from(e.data,'base64').toString()))prompts.add(e.id)
 },async()=>true)
 try{
   const key=utils.generateKeyPairSync('ed25519')
   const setup=spawnSync('docker',['exec','-i',container,'/bin/sh','-s'],{input:`set -eu
mkdir -p /run/sshd
ssh-keygen -A >/dev/null
for name in jumpa devops jumpc; do
 useradd -m -p '*' -s /bin/bash "$name"
 install -d -m 700 -o "$name" /home/$name/.ssh
 printf '%s\\n' '${key.public}' >/home/$name/.ssh/authorized_keys
done
for port in 22221 32221 42221; do
 /usr/sbin/sshd -p "$port" -o PidFile=/run/sshd-$port.pid -o PasswordAuthentication=no -o AllowTcpForwarding=local
done
`,encoding:'utf8'})
   expect(setup.status,setup.stderr).toBe(0)
   let via:string|undefined
   const ids:string[]=[]
   for(const [username,port] of [['jumpa',22221],['devops',32221],['jumpc',42221]] as const){
     let hostId='fixture'
     if(via){
       sessions.write(via,`ssh -p ${port} ${username}@127.0.0.1`)
       const route=await sessions.prepareJump(via)
       expect(route).toMatch(/^[a-f0-9]{64}$/)
       hostId='quick-jump-'+route+'-fixture'
     }
     const id=sessions.create({id:hostId,name:username,address:'127.0.0.1',port,username,auth:'key',group:'',tags:[],note:'',favorite:false},'terminal',via)
     await sessions.connectThrough(id,{},Buffer.from(key.private),undefined,()=>{})
     await vi.waitFor(()=>expect(prompts.has(id),states.get(id)).toBe(true),{timeout:7000})
     const files=await sessions.getSftp(id)
     expect(await new Promise<string>((resolve,reject)=>files.realpath('.',(err,path)=>err?reject(err):resolve(path)))).toBe('/home/'+username)
     expect(await sessions.operation(id,'performance',undefined)).toMatchObject({cpu:{cores:expect.any(Number)}})
     via=id;ids.push(id)
   }
   while(ids.length){
     const id=ids.pop()!
     sessions.write(id,'exit\r')
     await vi.waitFor(()=>expect(states.get(id)).toBe('closed'),{timeout:4000})
     for(const parent of ids)expect(states.get(parent)).toBe('connected')
   }
 }finally{
   sessions.closeAll();injected.mockRestore()
   spawnSync('docker',['stop','-t','1',container])
 }
},40000)
