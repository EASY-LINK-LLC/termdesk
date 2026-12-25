import {describe,it,expect,vi} from 'vitest'
import {hostSystemKey} from '../src/shared/hostSystem'
import {formatSshCommand} from '../src/shared/sshCommand'
import type {Host} from '../src/shared/model'
import type {Client} from 'ssh2'

describe('native SSH',()=>{
 it('keeps legacy route identities isolated from direct hosts',()=>{
   const host={username:'qa',address:'localhost',port:22} as Host
   const saved={...host,id:'jump-'+('a'.repeat(64))+'-fixture'}
   expect(hostSystemKey(saved)).not.toBe(hostSystemKey(host))
   expect(hostSystemKey({...saved,id:'quick-'+saved.id})).toBe(hostSystemKey(saved))
 })
 const target={username:'devops',address:'127.0.0.1',port:32221}
 it('formats the host library command for the remote OpenSSH client',()=>{
   expect(formatSshCommand(target)).toBe('ssh -p 32221 -l devops -- 127.0.0.1')
 })
})

// Opt-in real OpenSSH. The alias and second server exist only in the container.
it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('keeps native aliases and monitoring on the original SSH connection',async()=>{
 const {spawn,spawnSync}=await import('node:child_process')
 const {randomBytes}=await import('node:crypto')
 const password=randomBytes(24).toString('hex')
 const locks:boolean[]=[]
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
 let output=''
 const sessions=new SshSessions(e=>{
   if(e.type==='state')states.set(e.id,e.state)
   if(e.type==='terminal-input-lock')locks.push(e.locked)
   if(e.type==='data'){
     const text=Buffer.from(e.data,'base64').toString()
     output=(output+text).slice(-4096)
     if(/[$#] $/.test(text))prompts.add(e.id)
   }
 },async()=>true)
 try{
   const key=utils.generateKeyPairSync('ed25519')
   const setup=spawnSync('docker',['exec','-i',container,'/bin/sh','-s'],{input:`set -eu
mkdir -p /run/sshd
ssh-keygen -A >/dev/null
for name in jumpa devops; do
 useradd -m -p '*' -s /bin/bash "$name"
 install -d -m 700 -o "$name" /home/$name/.ssh
 printf '%s\\n' '${key.public}' >/home/$name/.ssh/authorized_keys
done
if command -v firewall-offline-cmd >/dev/null && command -v sudo >/dev/null && getent group wheel >/dev/null; then
  usermod -aG wheel jumpa
  printf 'jumpa:%s\\n' '${password}' | chpasswd
  echo check-sudo
fi
# An alias and its identity exist only on the first server.
ssh-keygen -q -t ed25519 -N '' -f /home/jumpa/.ssh/id_ed25519
cat /home/jumpa/.ssh/id_ed25519.pub >>/home/devops/.ssh/authorized_keys
cat >/home/jumpa/.ssh/config <<'CONFIG'
Host server1
    HostName 127.0.0.1
    Port 32221
    User devops
    BatchMode yes
    StrictHostKeyChecking yes
CONFIG
echo "[127.0.0.1]:32221 $(cat /etc/ssh/ssh_host_ed25519_key.pub)" >/home/jumpa/.ssh/known_hosts
chown -R jumpa:jumpa /home/jumpa/.ssh
echo 'echo native-login-$(id -un)' > /home/devops/.bash_profile
for port in 22221 32221; do
 /usr/sbin/sshd -p "$port" -o PidFile=/run/sshd-$port.pid -o PasswordAuthentication=no -o AllowTcpForwarding=no
done
`,encoding:'utf8'})
   expect(setup.status,setup.stderr).toBe(0)
   const username='jumpa'
   const id=sessions.create({id:'fixture',name:username,address:'127.0.0.1',port:22221,username,auth:'key',group:'',tags:[],note:'',favorite:false})
   sessions.connect(id,{},Buffer.from(key.private))
   await vi.waitFor(()=>expect(prompts.has(id),states.get(id)).toBe(true),{timeout:7000})
   const files=await sessions.getSftp(id)
   expect(await new Promise<string>((resolve,reject)=>files.realpath('.',(err,path)=>err?reject(err):resolve(path)))).toBe('/home/'+username)
   expect(await sessions.operation(id,'performance',undefined)).toMatchObject({cpu:{cores:expect.any(Number)}})
   expect(await sessions.operation(id,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
   output=''
   sessions.write(id,'ssh server1')
   sessions.write(id,'\r')
   await vi.waitFor(()=>expect(output).toContain('native-login-devops'),{timeout:6000})
   expect(sessions.host(id).username).toBe('jumpa')
   expect(await sessions.operation(id,'terminalStatus',undefined)).toEqual({restricted:true})
   for(const kind of ['softwareInventory','firewall','tuning'] as const)
     await expect(sessions.operation(id,kind,undefined)).rejects.toThrow('嵌套 SSH')
   expect(await sessions.operation(id,'performance',undefined)).toMatchObject({cpu:{cores:expect.any(Number)}})
   expect(await new Promise<string>((resolve,reject)=>files.realpath('.',(err,path)=>err?reject(err):resolve(path)))).toBe('/home/jumpa')
   output=''
   sessions.write(id,'exit\r')
   await vi.waitFor(()=>expect(output).toMatch(/[$#] $/),{timeout:5000})
   expect(await sessions.operation(id,'performance',undefined)).toMatchObject({cpu:{cores:expect.any(Number)}})
   expect(await sessions.operation(id,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
   if(image==='termdesk-ssh-lab-almalinux-firewall:local')expect(setup.stdout).toContain('check-sudo')
   if(setup.stdout.includes('check-sudo')){
     output=''
     sessions.write(id,'sudo -i\r')
     await vi.waitFor(()=>expect(/password.*:\s*$/i.test(output)).toBe(true),{timeout:5000})
     expect(await sessions.operation(id,'terminalStatus',undefined)).not.toMatchObject({root:true})
     sessions.write(id,password+'\r')
     await vi.waitFor(()=>expect(/#\s*$/.test(output)).toBe(true),{timeout:5000})
     expect(await sessions.operation(id,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
     expect(await sessions.operation(id,'firewall',undefined)).toMatchObject({manager:'firewalld',active:false,port:22221})
     expect(locks).toEqual([true,false])
     expect(await sessions.operation(id,'softwareInventory',undefined)).toMatchObject({terminalRoot:true})
     expect(output.includes('termdesk-op.')).toBe(false)
     output=''
     sessions.write(id,'exit\r')
     await vi.waitFor(()=>expect(/\$\s*$/.test(output)).toBe(true),{timeout:5000})
     expect(await sessions.operation(id,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
   }
   expect(injected).toHaveBeenCalledOnce()
 }finally{
   sessions.closeAll();injected.mockRestore()
   spawnSync('docker',['stop','-t','1',container])
 }
},40000)
