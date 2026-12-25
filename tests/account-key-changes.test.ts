import {sudoSetup,suSetup} from '../src/main/sudoSetup'
import {elevationPayload,loginPayload,RdpElevation} from '../src/main/rdpLogin'
import type {HardwareIdentity} from '../src/main/fidoAgent'
import {sudoNamespace} from '../src/main/sudoAgent'
import {createHash,randomBytes,generateKeyPairSync,sign} from 'node:crypto'
import {spawn,spawnSync} from 'node:child_process'
import {Client,utils,type ConnectConfig} from 'ssh2'
import {expect,it,vi} from 'vitest'
import {LinuxAccountOperations} from '../src/main/linuxAccount'
import {Duplex} from 'node:stream'
import {allowNewAccount,rootLoginPolicy} from '../src/main/rootLoginPolicy'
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
  const lines=['set -eu','mkdir -p /run/sshd; ssh-keygen -A >/dev/null','export SSH_CONNECTION="192.0.2.1 50000 192.0.2.2 22"','before=$(getent shadow root | sha256sum)','config=$(sha256sum /etc/ssh/sshd_config)','useradd -m tdlogin']
  for (const sudo of [false,true]) {
    const username=sudo?'tdadmin':'tduser'
    const ops=new LinuxAccountOperations(unexpected,{current:22,probe:async()=>{},login:unexpected},{save:unexpected,read:unexpected,clear:unexpected})
    const account={mode:'terminal' as const,username,sudo,credentialId:'00000000-0000-4000-a000-000000000001'}
    await ops.create({} as Client,account,[a],namespace,async script=>{
      if(script.includes('policy=allowUsers')){
        lines.push(`(
${script.replace('uid=1002','uid=$(id -u '+username+')')}
)`)
        return {code:0,output:'unchanged'}
      }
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

// Opt in to a private systemd namespace only for the socket/service matrix.
// No host mounts, published ports, or connection to the regular SSH lab.
const systemdMode=process.env.TERMDESK_ACCOUNT_TEST_SYSTEMD
function isolatedSsh(boot:string[]) {
  const start=spawnSync('docker',['run','--rm','--pull','never','--network','none','-d',...boot],{encoding:'utf8'})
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
  return {id,exec,proxy}
}

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE).each(['tdlogin','root'])('initializes with the verified root shell for %s without exposing input',async(username)=>{
  const image=process.env.TERMDESK_ACCOUNT_TEST_IMAGE!
  if(systemdMode) expect(['service','generator','static']).toContain(systemdMode)
  const boot=systemdMode ? [
    '--cgroupns','private','--cap-add','SYS_ADMIN','--tmpfs','/run','--tmpfs','/run/lock','--tmpfs','/tmp',
    '-e','container=docker','--entrypoint','/bin/sh',image,'-ec',`
mount -o remount,bind,rw,nosuid,nodev,noexec /sys/fs/cgroup
ssh-keygen -A >/dev/null
systemctl --root=/ disable ufw.service firewalld.service 2>/dev/null || :
exec setpriv --bounding-set=-sys_admin /usr/lib/systemd/systemd --unit=multi-user.target`
  ] : ['--entrypoint','sleep',image,'90']
  const {id,exec,proxy}=isolatedSsh(boot)
  let sessions:SshSessions|undefined
  try {
    // No NET_ADMIN in the network-isolated fixture. Test the no-firewall path.
    const login=utils.generateKeyPairSync('ed25519'), next=utils.generateKeyPairSync('ed25519')
    const before=randomBytes(24).toString('hex'),password=randomBytes(24).toString('hex')
    if(systemdMode) exec(`set -eu
for i in $(seq 1 100); do
  case "$(systemctl is-system-running 2>/dev/null || :)" in running|degraded) exit 0;; esac
  sleep 0.1
done
exit 1`)
    const restart=systemdMode==='service' ? `
if systemctl cat ssh.socket >/dev/null 2>&1; then systemctl disable --now ssh.socket; fi
systemctl restart sshd.service || systemctl restart ssh.service` : systemdMode ? `
${systemdMode==='static' ? `
rm -f /usr/lib/systemd/system-generators/sshd-socket-generator
sed -i '/^Port /d' /etc/ssh/sshd_config
mkdir -p /etc/systemd/system/ssh.socket.d
printf '%s\\n' '[Socket]' 'ListenStream=' 'ListenStream=127.0.0.1:22222' >/etc/systemd/system/ssh.socket.d/addresses.conf` : 'test -x /usr/lib/systemd/system-generators/sshd-socket-generator'}
systemctl daemon-reload
systemctl restart ssh.socket ssh.service` : '/usr/sbin/sshd'
    const home=username==='root'?'/root':'/home/tdlogin'
    exec(`set -eu
for tool in ufw firewall-cmd; do
  if command -v "$tool" >/dev/null; then mv "$(command -v "$tool")" "/tmp/fixture-$tool"; fi
done
mkdir -p /run/sshd
ssh-keygen -A >/dev/null
printf 'Port 22222\\nHostKey /etc/ssh/ssh_host_ed25519_key\\nPidFile /run/sshd.pid\\nUsePAM yes\\nInclude /etc/ssh/td-allow.conf\\n' >/etc/ssh/sshd_config
printf 'AllowUsers root tdlogin\\n' >/etc/ssh/td-allow.conf
useradd -m -s /bin/bash -p '*' tdlogin
install -d -m 700 -o ${username} ${home}/.ssh
printf '%s\\n' '${login.public}' >${home}/.ssh/authorized_keys
printf 'root:%s\\n' '${before}' | chpasswd
${restart}`)
    let original=exec('getent shadow root | sha256sum')
    const standalonePassword=randomBytes(24).toString('hex')
    let recoverySaved=false
    const elevationKeys=new Map<string,Buffer>()
    const verifyPolicy=systemdMode==='service'
    const locks:boolean[]=[]
    let draft='',saved=false,tail='',changed=false,verified=false,signed=false
    sessions=new SshSessions(event=>{
      if(event.type==='terminal-input-lock'){
        locks.push(event.locked)
        if(event.locked)expect(()=>sessions!.write(event.id,'cannot-enter')).toThrow('输入已暂停')
      }
      if(event.type==='software-elevation' && event.requestId){
        signed=true
        void sessions!.answerElevation(event.id,event.requestId,'test')
      }
      if(event.type==='data') {
        tail=(tail+Buffer.from(event.data,'base64').toString()).slice(-4000)
        if(tail.includes(password)||tail.includes(standalonePassword)) changed=true
      }
    },async()=>true,async(_host,value,account)=>{
      if(!account){recoverySaved=value===standalonePassword;return}
      saved=value===password && account.port===25222 && account.username==='devops'
      expect(exec('ss -H -ltn "sport = :22222"')).toBeTruthy()
    },()=>({save:v=>{draft=v},read:()=>draft,clear:()=>{draft=''}}),undefined,async host=>{
      verified=host.port===25222 && host.username==='devops'
      return {privateKey:next.private}
    },verifyPolicy?{
      assertUnlocked(){},
      storeElevationKey(id,key){elevationKeys.set(id,Buffer.from(key))},
      clearElevationKey(id){elevationKeys.get(id)?.fill(0);elevationKeys.delete(id)},
      async withElevationKey(id,_password,sign){return sign(elevationKeys.get(id)!)}
    }:undefined)
    const sid=sessions.create({username,port:22222,address:'example.test',auth:'key',id:'fixture',name:'fixture',group:'',note:'',tags:[],favorite:false})
    sessions.connect(sid,{},Buffer.from(login.private))
    const waitFor=async(pattern:RegExp)=>vi.waitFor(()=>expect(pattern.test(tail),String(pattern)).toBe(true),{timeout:8000})
    if(username!=='root') {
      await waitFor(/\$\s*$/)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
      sessions.write(sid,'su -\r')
      await waitFor(/Password:\s*$/)
      sessions.write(sid,before+'\r')
      await waitFor(/#\s*$/)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
      sessions.write(sid,'echo untouched')
      await expect(sessions.rootLoginPolicy(sid)).rejects.toThrow('当前输入')
      sessions.write(sid,'\r')
      await waitFor(/untouched[\s\S]*untouched/)
      await waitFor(/#\s*$/)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
      expect(await sessions.rootLoginPolicy(sid)).toBeTruthy()
      if(exec('command -v sudo || :')){
        tail=''
        sessions.write(sid,'sudo -i\r')
        await waitFor(/#\s*$/)
        expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
        expect(await sessions.rootLoginPolicy(sid)).toBeTruthy()
        tail=''
        sessions.write(sid,'exit\r')
        await waitFor(/#\s*$/)
      }
    }
    await waitFor(/#\s*$/)
    expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
    if(verifyPolicy) {
      const only={mode:'maintenance' as const,username,sudo:false as const}
      const config=exec('sha256sum /etc/ssh/sshd_config')
      if(username==='root'){
        await expect(sessions.createAccount(sid,{...only,rootPolicy:'no'},[])).rejects.toThrow('普通账号')
      }
      const rotation=await sessions.createAccount(sid,{...only,rootPassword:standalonePassword},[])
      expect(rotation.passwordSaved).toBe(true)
      expect(recoverySaved).toBe(true)
      expect(exec('sha256sum /etc/ssh/sshd_config')).toBe(config)
      expect(exec('getent shadow root | sha256sum')).not.toBe(original)
      original=exec('getent shadow root | sha256sum')
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
    }
    expect(await sessions.initializationUsed(sid)).toBe(false)
    const account={...(verifyPolicy?{mode:'initialize' as const,rootPolicy:'no' as const}:{}),username:'devops',port:25222,sudo:true,credentialId:'00000000-0000-4000-a000-000000000001',rootPassword:password}
    const result=await sessions.createAccount(sid,account,[next.public.split(' ').slice(0,2).join(' ')])
    expect(result.pendingStep,result.detail).toBeUndefined()
    expect(result.allowUsers).toBe('added')
    expect(exec('cat /etc/ssh/td-allow.conf')).toBe('AllowUsers root tdlogin')
    expect(exec('sshd -T | grep ^allowusers')).toBe('allowusers devops\nallowusers root\nallowusers tdlogin')
    expect(await sessions.initializationUsed(sid)).toBe(true)
    expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
    await expect(sessions.createAccount(sid,{...account,username:'seconduser'},[next.public.split(' ').slice(0,2).join(' ')])).rejects.toThrow('已执行过')
    expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
    await expect(sessions.createAccount(sid,{mode:'maintenance',oneClick:true,username,sudo:false,rootPassword:standalonePassword},[])).rejects.toThrow('已执行过')
    expect(exec('! getent passwd seconduser')).toBe('')
    if(verifyPolicy){
      expect(signed).toBe(true)
      expect(result.rootPolicy).toBe('no')
      expect(exec('sshd -T | grep ^permitrootlogin')).toBe('permitrootlogin no')
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
      expect(await sessions.rootLoginPolicy(sid)).toBe('no')
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:true})
      const edit=await sessions.createAccount(sid,{mode:'maintenance',username,sudo:false,rootPolicy:'yes'},[])
      expect(edit.rootPolicy).toBe('yes')
      expect(exec('sshd -T | grep ^permitrootlogin')).toBe('permitrootlogin yes')
    }
    expect(verified).toBe(true)
    expect(saved).toBe(true)
    expect(draft).toBe('')
    expect(changed).toBe(false)
    if(username!=='root'){
      expect(locks.length).toBeGreaterThan(1)
      expect(locks.at(-1)).toBe(false)
      expect(tail).not.toContain('termdesk-op.')
      expect(tail).not.toContain('cannot-enter')
      tail=''
      sessions.write(sid,'exit\r')
      await waitFor(/\$\s*$/)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
      await expect(sessions.rootLoginPolicy(sid)).rejects.toThrow('root')
    }
    expect(exec('getent shadow root | sha256sum')).not.toBe(original)
    expect(exec('find /run -maxdepth 1 -name "termdesk-rotate.*"')).toBe('')
    expect(exec('ss -H -ltn "sport = :22222"')).toBe('')
    expect(exec('ss -H -ltn "sport = :25222"')).toBeTruthy()
    if(systemdMode==='static' || systemdMode==='generator') {
      const actual=exec('systemctl show -p Listen ssh.socket')
      if(systemdMode==='static') expect(actual).toBe('Listen=127.0.0.1:25222 (Stream)')
      else {
        expect(actual).toContain('0.0.0.0:25222')
        expect(actual).toContain('[::]:25222')
        exec('test ! -e /etc/systemd/system/ssh.socket.d/zz-termdesk-port.conf')
      }
    } else if(systemdMode==='service') exec('! systemctl is-active --quiet ssh.socket && ! systemctl is-active --quiet sshd.socket')
  } finally {
    sessions?.closeAll()
    proxy.mockRestore()
    spawnSync('docker',['stop','-t','1',id])
  }
},65000)

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE)('preserves existing AllowUsers, Match scopes and source limits with real sshd parsing',async()=>{
  let script='',readRoot='',writeRoot=''
  await rootLoginPolicy(async body=>{readRoot=body;return {code:0,output:'no'}})
  await rootLoginPolicy(async body=>{writeRoot=body;return {code:0,output:'no'}},'no')
  await allowNewAccount(async body=>{script=body;return {code:0,output:'added'}},'devops','19812')
  runIsolated(`set -eu
mkdir -p /run/sshd /run/systemd/system
ssh-keygen -A >/dev/null
useradd -u 19812 -m devops
export SSH_CONNECTION='192.0.2.1 50000 192.0.2.2 22'
config=/etc/ssh/sshd_config
cat > /tmp/control.sh <<'END_SCRIPT'
systemctl() {
  if [ "$1" = reload ]; then
    echo reload >>/tmp/reloads
    if [ -e /tmp/fail ]; then rm /tmp/fail; return 1; fi
  fi
  return 0
}
END_SCRIPT
cat > /tmp/allow.sh <<'END_SCRIPT'
. /tmp/control.sh
${script}
END_SCRIPT
check() {
  printf '%s\\n' "$1" > "$config"
  cp "$config" /tmp/original
  rc=0
  answer=$(sh /tmp/allow.sh) || rc=$?
  [ "$rc:$answer" = "$2" ] || { echo "unexpected whitelist result: $rc:$answer" >&2; exit 1; }
  if [ "$#" = 3 ]; then
    [ "$({ echo "AllowUsers $3"; cat /tmp/original; } | sha256sum)" = "$(sha256sum < "$config")" ]
    [ "$(sh /tmp/allow.sh)" = unchanged ]
  else
    [ "$(sha256sum </tmp/original)" = "$(sha256sum < "$config")" ]
  fi
}
check '# AllowUsers disabled' 0:unchanged
check 'AllowUsers root devops' 0:unchanged
check 'AllowUsers dev*' 0:unchanged
check 'AllowUsers devops@192.0.2.2' 0:unchanged
check 'Match Address 192.0.2.1
  AllowUsers root' 66:
check 'AllowUsers root
Match User devops
  AllowUsers other' 66:
[ ! -e /tmp/reloads ]
check 'AllowUsers root other # preserve
AllowUsers operator
Match User other
  AllowUsers other' 0:added devops
check 'AllowUsers root@192.0.2.0/24' 0:source devops@192.0.2.1
touch /tmp/fail
check 'AllowUsers root' 64:
[ "$(wc -l </tmp/reloads)" = 4 ]
cat > /tmp/root.sh <<'END_SCRIPT'
. /tmp/control.sh
${writeRoot}
END_SCRIPT
cat > /tmp/read.sh <<'END_SCRIPT'
${readRoot}
END_SCRIPT
[ "$(sh /tmp/root.sh)" = no ]
[ "$(sh /tmp/read.sh)" = no ]
[ "$(sshd -T | grep ^allowusers)" = "allowusers root" ]
`)
},65000)

it.skipIf(!process.env.TERMDESK_ACCOUNT_TEST_IMAGE).each([
  {remote:false,proved:true},{remote:false,proved:false},
  {remote:true,proved:true},{remote:true,proved:false}
])('checks the enrolled host key before YubiKey su (remote=$remote, proved=$proved)',async ({remote,proved})=>{
  const {id,exec,proxy}=isolatedSsh(['--entrypoint','sleep',process.env.TERMDESK_ACCOUNT_TEST_IMAGE!,'60'])
  let sessions:SshSessions|undefined
  try {
    const rp='ssh:termdesk-test', algorithm='sk-ecdsa-sha2-nistp256@openssh.com'
    const generate=()=>generateKeyPairSync('ec',{namedCurve:'prime256v1'})
    const key=generate()
    const field=(b:Buffer)=>{const len=Buffer.alloc(4);len.writeUInt32BE(b.length);return Buffer.concat([len,b])}
    const encode=(pair:ReturnType<typeof generate>)=>{
      const {x,y}=pair.publicKey.export({format:'jwk'})
      const point=Buffer.concat([Buffer.from([4]),Buffer.from(x!,'base64url'),Buffer.from(y!,'base64url')])
      return algorithm+' '+Buffer.concat([Buffer.from(algorithm),Buffer.from('nistp256'),point,Buffer.from(rp)].map(field)).toString('base64')
    }
    const publicKey=encode(key),other=encode(generate())
    const [server,registered]=exec(`set -eu
mkdir -p /run/sshd
ssh-keygen -A >/dev/null
printf 'Port 22222\\nHostKey /etc/ssh/ssh_host_ed25519_key\\nHostKey /etc/ssh/ssh_host_ecdsa_key\\nUsePAM yes\\n' >/etc/ssh/sshd_config
useradd -u 19812 -m -s /bin/bash -p '*' devops
install -d -m 700 -o devops /home/devops/.ssh
printf '%s\\n' '${publicKey}' >/home/devops/.ssh/authorized_keys
/usr/sbin/sshd
cut -d' ' -f2 /etc/ssh/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ecdsa_key.pub`).split('\n')
    // The account was initialized via ECDSA, but this session negotiates Ed25519.
    const ns=sudoNamespace(proved?Buffer.from(registered,'base64'):randomBytes(32),'devops')
    exec(`(
${sudoSetup('devops','19812',ns)}
) <<'KEYS'
${other}
${publicKey}
KEYS`)
    if(remote){
      // Exercise the existing-account upgrade, then use the real PAM stack.
      exec(`set -eu
base=/etc/termdesk-sudo
before=$(sha256sum "$base/devops/signers" "$base/devops/namespace" /etc/pam.d/su)
for file in "$base/.su/auth" "$base/devops/auth"; do printf '#!/bin/sh\\nexit 1\\n' > "$file"; done
(
${suSetup('devops',ns,true)}
)
test "$before" = "$(sha256sum "$base/devops/signers" "$base/devops/namespace" /etc/pam.d/su)"
test "$(sha256sum < "$base/.su/auth")" = "$(sha256sum < "$base/devops/auth")"`)
    }
    const stages:string[]=[]
    let forwarding:import('../src/shared/ssh').ForwardingState|undefined
    let tail='',state='',prompt=false
    sessions=new SshSessions(event=>{
      if(event.type==='data' && event.prompt)prompt=true
      if(event.type==='hardware-forwarding')forwarding=event.state
      if(event.type==='elevation')stages.push(event.stage)
      if(event.type==='state')state=event.state
      if(event.type==='data')tail=(tail+Buffer.from(event.data,'base64').toString()).slice(-1024)
    },async(_,hostKey)=>hostKey.toString('base64')===server)
    const sid=sessions.create({username:'devops',port:22222,address:'example.test',auth:'key',id:'fixture',name:'fixture',group:'',note:'',tags:[],favorite:false})
    let counter=0
    const signFixture=(challenge:string)=>{
      const flags=Buffer.from([remote?5:1,0,0,0,++counter])
      const bytes=Buffer.concat([createHash('sha256').update(rp).digest(),flags,Buffer.from(challenge,'base64')])
      const raw=sign('sha256',bytes,{key:key.privateKey,dsaEncoding:'ieee-p1363'})
      const integer=(value:Buffer)=>{
        while(value.length>1 && value[0]===0 && value[1]<128)value=value.subarray(1)
        return field(value[0]>=128?Buffer.concat([Buffer.from([0]),value]):value)
      }
      return Buffer.concat([integer(raw.subarray(0,32)),integer(raw.subarray(32)),flags])
    }
    const approvals=new RdpElevation(),scope={}
    const identity:HardwareIdentity=remote?{
      publicKey,remoteRoute:'mac',
      async sign(){throw Error('unexpected local signing')},
      async remoteLogin(request,data){
        const checked=approvals.resolve(scope,loginPayload(request),{}).group[0]
        expect(checked.data).toEqual(data)
        approvals.remember(scope,request)
        return signFixture(checked.challenge)
      },
      async remoteSudo(request,data,_signal,proofs){
        const approval=approvals.resolve(scope,elevationPayload(request,data,proofs),{})
        expect(approval.elevation).toBe(true)
        expect(approval.group[0].data).toEqual(data)
        return signFixture(approval.group[0].challenge)
      }
    }:{publicKey,touchOnly:true,sudo:true,async sign(_pin,challenge,_signal,touch){
      touch()
      return signFixture(challenge)
    }}
    sessions.connect(sid,{},undefined,identity)
    await vi.waitFor(()=>{expect(state).toBe('connected');expect(/\$\s*$/.test(tail)).toBe(true)},{timeout:6000})
    if(!proved){
      sessions.write(sid,'su\r')
      await vi.waitFor(()=>expect(/su: System error/.test(tail)).toBe(true),{timeout:6000})
      expect(stages).toEqual([])
      expect(counter).toBe(1)
      await expect(sessions.loginAccountAdminEnabled(sid)).rejects.toThrow('无法读取')
      return
    }
    for(const command of ['su','su -','sudo -v']){
      tail=''
      stages.length=0
      prompt=false
      sessions.write(sid,command+'\r')
      const validateOnly=command==='sudo -v'
      const result=validateOnly?/\$\s*$/:/#\s*$|su: /
      await vi.waitFor(()=>expect(result.test(tail)).toBe(true),{timeout:6000})
      expect(stages).toEqual(remote?['insert','closed']:['insert','touch','closed'])
      expect(prompt).toBe(true)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:!validateOnly})
      if(validateOnly)continue
      prompt=false
      sessions.write(sid,'exit\r')
      await vi.waitFor(()=>expect(/\$\s*$/.test(tail)).toBe(true))
      expect(prompt).toBe(true)
      expect(await sessions.operation(sid,'terminalStatus',undefined)).toEqual({restricted:false,root:false})
    }
    expect(counter).toBe(4)
    expect(await sessions.loginAccountAdminEnabled(sid)).toBe(true)
    expect(exec('cat /etc/termdesk-sudo/devops/namespace')).toBe(ns)
    if(remote){
      expect(()=>sessions!.setHardwareForwarding(sid,true)).toThrow()
      return
    }
    // Independent sshd host key, ordinary OpenSSH client on A. No external network.
    expect(forwarding).toMatchObject({available:true,enabled:false})
    const target=exec(`set -eu
ssh-keygen -q -t ed25519 -N '' -f /tmp/host_b
useradd -m -s /bin/bash -p '*' second
install -d -m 700 -o second /home/second/.ssh
printf '%s\\n' '${publicKey}' >/home/second/.ssh/authorized_keys
test ! -e /home/devops/.ssh/known_hosts
/usr/sbin/sshd -f /dev/null -p 22223 -h /tmp/host_b -o PidFile=/tmp/sshd_b.pid -o UsePAM=yes
cut -d' ' -f2 /tmp/host_b.pub`)
    const fingerprint='SHA256:'+createHash('sha256').update(Buffer.from(target,'base64')).digest('base64').replace(/=+$/,'')
    const attempt=()=>{
      tail=''
      sessions!.write(sid,'ssh -o PreferredAuthentications=publickey -o StrictHostKeyChecking=ask -p 22223 second@127.0.0.1 id -un\r')
    }
    sessions.setHardwareForwarding(sid,true)
    for(const answer of ['no','yes']){
      attempt()
      await vi.waitFor(()=>expect(tail).toContain('yes/no'),{timeout:4000})
      expect(tail).toContain(fingerprint)
      expect(forwarding?.request).toBeUndefined()
      expect(counter).toBe(4)
      sessions.write(sid,answer+'\r')
      if(answer==='no'){
        await vi.waitFor(()=>expect(tail).toContain('Host key verification failed'),{timeout:4000})
        expect(forwarding?.request).toBeUndefined()
      }
    }
    await vi.waitFor(()=>expect(forwarding?.request,tail).toMatchObject({username:'second',fingerprint,stage:'confirm'}),{timeout:4000})
    expect(forwarding?.request?.matchedEndpoint).toBeUndefined()
    expect(counter).toBe(4)
    const first=forwarding!.request!.requestId
    sessions.answerForwarding(sid,first,'confirm')
    await vi.waitFor(()=>expect(tail).toMatch(/[\r\n]second\r\n/),{timeout:4000})
    expect(counter).toBe(5)
    sessions.setHardwareForwarding(sid,false)
    attempt()
    await vi.waitFor(()=>expect(tail).toContain('Permission denied'),{timeout:4000})
    expect(tail).not.toContain('yes/no')
    expect(counter).toBe(5)
    sessions.setHardwareForwarding(sid,true)
    attempt()
    await vi.waitFor(()=>expect(forwarding?.request?.stage).toBe('confirm'),{timeout:4000})
    expect(tail).not.toContain('yes/no')
    expect(forwarding?.request?.requestId).not.toBe(first)
    sessions.lock()
    expect(forwarding?.enabled).toBe(false)
    expect(forwarding?.request).toBeUndefined()
    await vi.waitFor(()=>expect(tail).toContain('Permission denied'),{timeout:4000})
    expect(counter).toBe(5)
  } finally {
    sessions?.closeAll()
    proxy.mockRestore()
    spawnSync('docker',['stop','-t','1',id])
  }
},30000)
