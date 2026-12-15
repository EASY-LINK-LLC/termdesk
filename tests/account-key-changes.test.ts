import {createHash,randomBytes} from 'node:crypto'
import {spawn,spawnSync} from 'node:child_process'
import {Client,utils,type ConnectConfig} from 'ssh2'
import {expect,it,vi} from 'vitest'
import {LinuxAccountOperations} from '../src/main/linuxAccount'
import {Duplex} from 'node:stream'
import {SshSessions} from '../src/main/ssh'
import {existingAccountScript} from '../src/main/terminalAccount'

const namespace='termdesk-sudo-'+'a'.repeat(64)
const hash=(v:string)=>createHash('sha256').update(v).digest('hex')
const pub=()=>utils.generateKeyPairSync('ed25519').public.split(' ').slice(0,2).join(' ')
const fp=(k:string)=>'SHA256:'+createHash('sha256').update(Buffer.from(k.split(' ')[1],'base64')).digest('base64').replace(/=+$/,'')
const [a,b,c]=[pub(),pub(),pub()]
const initial={revision:hash(''),adminEnabled:false,remove:[],fingerprints:[fp(a),fp(b)]}
const mixed={revision:hash(a+'\n'+b+'\n'),adminEnabled:true,remove:[fp(a)],fingerprints:[fp(c)]}
const make=(keys:string[],admin:boolean,change:typeof mixed)=>existingAccountScript('tdkeys','19812',keys,admin,namespace,change)
it('binds the review to the selected public key material',()=>{
  expect(()=>make([c],false,{...mixed,fingerprints:[fp(a)]})).toThrow('公钥选择已变化')
  for(const script of [make([a,b],true,initial),make([c],false,mixed),make([],false,{...mixed,fingerprints:[]})])
    expect(spawnSync('sh',['-n'],{input:script}).status).toBe(0)
})
function runIsolated(script:string) {
  const result=spawnSync('docker',['run','--rm','--pull','never','--network','none','-i','--entrypoint','/bin/sh',process.env.TERMDESK_ACCOUNT_TEST_IMAGE!,'-s'],{input:script,encoding:'utf8',timeout:60000})
  expect(result.status,result.stderr).toBe(0)
}

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('creates a separate login with and without elevation, preserving root and SSH settings',async()=>{
  const unexpected=():never=>{throw Error('unexpected change to the host login or root password')}
  const lines=['set -eu','before=$(getent shadow root | sha256sum)','config=$(sha256sum /etc/ssh/sshd_config)','useradd -m tdlogin']
  for (const sudo of [false,true]) {
    const username=sudo?'tdadmin':'tduser'
    const ops=new LinuxAccountOperations(unexpected,{current:22,probe:async()=>{},login:unexpected},{save:unexpected,read:unexpected,clear:unexpected})
    const account={mode:'terminal' as const,username,sudo,credentialId:'00000000-0000-4000-a000-000000000001'}
    await ops.create({} as Client,account,[a],namespace,async script=>{
      lines.push(`cat > /tmp/create.sh <<'END_SCRIPT'
${script}
END_SCRIPT
sh /tmp/create.sh
auth=/home/${username}/.ssh/authorized_keys
test "$(stat -c %U:%a "$auth")" = '${username}:600'
grep -Fxq -- '${a}' "$auth"
${sudo ? 'grep -qx tdadmin /etc/termdesk-sudo/.su/users && visudo -c >/dev/null || exit 91' : 'test ! -e /etc/sudoers.d/termdesk-tduser'}
rc=0
sh /tmp/create.sh || rc=$?
test "$rc" = 22`)
      return {code:0,output:'TD_UID=1002'}
    })
  }
  lines.push('test "$before" = "$(getent shadow root | sha256sum)"','test "$config" = "$(sha256sum /etc/ssh/sshd_config)"','id tdlogin >/dev/null')
  runIsolated(lines.join('\n')+'\n')
},65000)

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('applies reviewed changes to SSH and managed signers in an isolated Linux container',()=>{
  const script=`set -eu
useradd -u 19812 -m tdkeys
(
${make([a,b],true,initial)}
)
(
${make([c],false,mixed)}
)
auth=/home/tdkeys/.ssh/authorized_keys
sign=/etc/termdesk-sudo/tdkeys/signers
[ "$(stat -c '%u:%a' "$auth")" = '19812:600' ]
[ "$(wc -l < "$auth")" -eq 2 ] && [ "$(wc -l < "$sign")" -eq 2 ]
! grep -Fq -- '${a}' "$auth" || exit 1
! grep -Fq -- '${a}' "$sign" || exit 1
for key in '${b}' '${c}'; do grep -Fxq -- "$key" "$auth"; grep -Fxq -- "tdkeys $key" "$sign"; done
`
  runIsolated(script)
},65000)

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('initializes through an elevated shell, verifies the real new SSH listener and rotates root securely',async()=>{
  const start=spawnSync('docker',['run','--rm','--pull','never','--network','none','-d','--entrypoint','sleep',process.env.TERMDESK_ACCOUNT_TEST_IMAGE!,'90'],{encoding:'utf8'})
  expect(start.status,start.stderr).toBe(0)
  const id=start.stdout.trim()
  const exec=(script:string)=>{
    const reply=spawnSync('docker',['exec','-i',id,'/bin/sh','-s'],{input:script+'\n',encoding:'utf8',timeout:20000})
    if (reply.status!==0) throw Error('fixture shell exit '+reply.status+': '+reply.stderr.slice(0,250))
    return reply.stdout.trim()
  }
  // Pipe all SSH sockets to the loopback interface of this container only.
  const connect=Client.prototype.connect
  const proxy=vi.spyOn(Client.prototype,'connect').mockImplementation(function(this:Client,cfg:ConnectConfig){
    if (cfg.port!==22222 && cfg.port!==25222) throw Error('unexpected port')
    const child=spawn('docker',['exec','-i',id,'python3','-c',`import os,socket,select
s=socket.create_connection(('127.0.0.1',${cfg.port}),5)
s.settimeout(None)
while True:
  for r in select.select([0,s],[],[])[0]:
    data=os.read(0,65536) if r==0 else s.recv(65536)
    if not data: quit()
    if r==0: s.sendall(data)
    else: os.write(1,data)`])
    const sock=Duplex.from({readable:child.stdout,writable:child.stdin})
    return connect.call(this,{...cfg,sock})
  })
  let sessions:SshSessions|undefined
  try {
    // No NET_ADMIN in the network-isolated fixture. Test the no-firewall path.
    const login=utils.generateKeyPairSync('ed25519'), next=utils.generateKeyPairSync('ed25519')
    const before=randomBytes(24).toString('hex'),password=randomBytes(24).toString('hex')
    exec(`set -eu
if command -v ufw >/dev/null; then mv "$(command -v ufw)" /tmp/fixture-ufw; fi
mkdir -p /run/sshd
ssh-keygen -A >/dev/null
printf 'Port 22222\\nHostKey /etc/ssh/ssh_host_ed25519_key\\nPidFile /run/sshd.pid\\nUsePAM yes\\n' >/etc/ssh/sshd_config
useradd -m -s /bin/bash -p '*' tdlogin
install -d -m 700 -o tdlogin /home/tdlogin/.ssh
printf '%s\\n' '${login.public}' >/home/tdlogin/.ssh/authorized_keys
printf 'root:%s\\n' '${before}' | chpasswd
/usr/sbin/sshd`)
    const original=exec('getent shadow root | sha256sum')
    let draft='',saved=false,tail='',changed=false,verified=false
    sessions=new SshSessions(event=>{
      if(event.type==='data') {
        tail=(tail+Buffer.from(event.data,'base64').toString()).slice(-4000)
        if(tail.includes(password)) changed=true
      }
    },async()=>true,async(_host,value,account)=>{
      saved=value===password && account.port===25222 && account.username==='devops'
      expect(exec('ss -H -ltn "sport = :22222"')).toBeTruthy()
    },()=>({save:v=>{draft=v},read:()=>draft,clear:()=>{draft=''}}),undefined,async host=>{
      verified=host.port===25222 && host.username==='devops'
      return {privateKey:next.private}
    })
    const sid=sessions.create({username:'tdlogin',port:22222,address:'example.test',auth:'key',id:'fixture',name:'fixture',group:'',note:'',tags:[],favorite:false})
    sessions.connect(sid,{},Buffer.from(login.private))
    const waitFor=async(pattern:RegExp)=>vi.waitFor(()=>expect(pattern.test(tail)).toBe(true),{timeout:8000})
    await waitFor(/\$\s*$/)
    expect(await sessions.terminalAccountRoot(sid)).toBe(false)
    sessions.write(sid,'su -\r')
    await waitFor(/Password:\s*$/)
    sessions.write(sid,before+'\r')
    await waitFor(/#\s*$/)
    expect(await sessions.terminalAccountRoot(sid)).toBe(true)
    const account={username:'devops',port:25222,sudo:true,credentialId:'00000000-0000-4000-a000-000000000001',rootPassword:password}
    const result=await sessions.createAccount(sid,account,[next.public.split(' ').slice(0,2).join(' ')])
    expect(result.pendingStep,result.detail).toBeUndefined()
    expect(verified).toBe(true)
    expect(saved).toBe(true)
    expect(draft).toBe('')
    expect(changed).toBe(false)
    expect(exec('getent shadow root | sha256sum')).not.toBe(original)
    expect(exec('find /run -maxdepth 1 -name "termdesk-rotate.*"')).toBe('')
    expect(exec('ss -H -ltn "sport = :22222"')).toBe('')
    expect(exec('ss -H -ltn "sport = :25222"')).toBeTruthy()
  } finally {
    sessions?.closeAll()
    proxy.mockRestore()
    spawnSync('docker',['stop','-t','1',id])
  }
},65000)
