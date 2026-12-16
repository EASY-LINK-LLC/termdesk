import {spawnSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {portCommand} from '../src/main/sshPortMigration'

// Run the production shell against a private tree. No host services or
// firewall/SELinux commands are run. Model a socket-only port, as on upgrades.
describe.skipIf(process.platform==='win32')('SSH listener transaction',()=>{
  let dir:string
  const original='# leave other directives intact\nPasswordAuthentication no\n'
  const config='etc/ssh/sshd_config', override='etc/systemd/system/ssh.socket.d/zz-termdesk-port.conf'
  const read=(path:string)=>readFileSync(join(dir,path),'utf8')
  beforeEach(()=>{
    dir=mkdtempSync(join(tmpdir(),'td-port-'))
    for(const sub of ['etc/ssh','etc/systemd/system','run/systemd/system'])mkdirSync(join(dir,sub),{recursive:true})
    writeFileSync(join(dir,config),original)
  })
  afterEach(()=>rmSync(dir,{recursive:true,force:true}))
  function run(final=false,opts:Record<string,string>={}) {
    const prefix=`
SSH_CONNECTION="127.0.0.1 4444 127.0.0.1 2200"
id() { echo 0; }
flock() { :; }
sha256sum() { cksum; }
sshd() {
  [ "$1" = -T ] || return 0
  awk '$1=="Port"{print "port", $2; print "listenaddress 127.0.0.1:" $2; found=1} END{if(!found)print "port 22"}' "\${3:-$config}"
}
ss() { grep -q "^Port 25001$" "$config" && echo bound || :; }
getenforce() { echo Enforcing; }
semanage() {
  if [ "$2" = -l ]; then echo "ssh_port_t tcp 22, 2200"; echo "$LABELS"; return; fi
  echo "$*" >> labels
}
systemctl() {
  case "$*" in
    'is-active --quiet ssh.socket') return 0;;
    'show -p Accept --value ssh.socket') echo no;;
    'show -p Triggers --value ssh.socket') echo ssh.service;;
    'show -p KillMode --value ssh.service') echo "$KILL_MODE";;
    'show -p Listen ssh.socket')
      if [ -f ${override} ]; then sed -n 's/^ListenStream=\\(..*\\)$/Listen=\\1 (Stream)/p' ${override}
      else echo 'Listen=127.0.0.1:2200 (Stream)'; fi;;
    daemon-reload) :;;
    'restart ssh.socket ssh.service')
      if [ "$FAIL_ONCE" = yes ] && [ ! -f failed ]; then touch failed; return 1; fi
      echo restart >> restarted;;
    *) return 1;;
  esac
}
`
    const script=portCommand(25001,final)
      .replaceAll('/etc/','./etc/').replaceAll('/run/','./run/').replaceAll('/usr/lib/systemd/','./usr/lib/systemd/')
      .replace('/sys/fs/selinux/enforce','./enforce')
      .replaceAll('cp --preserve=all','cp -p')
      .replace('if command -v ufw','if false').replace('if command -v firewall-cmd','if false')
    return spawnSync('sh',['-s'],{cwd:dir,encoding:'utf8',input:prefix+script,
      env:{PATH:'/usr/bin:/bin',KILL_MODE:'process',LABELS:'unreserved_port_t tcp 1024-65535',FAIL_ONCE:'no',...opts}})
  }
  it('rolls back the socket, config and only the newly added label on restart failure',()=>{
    const result=run(false,{FAIL_ONCE:'yes'})
    expect(result.status,result.stderr).toBe(44)
    expect(read(config)).toBe(original)
    expect(existsSync(join(dir,override))).toBe(false)
    expect(read('restarted')).toBe('restart\n')
    expect(read('labels')).toBe('port -a -t ssh_port_t -p tcp 25001\nport -d -p tcp 25001\n')
  })
  it('keeps both ports and the previously authorized SELinux range when finalization fails',()=>{
    const opts={LABELS:'ssh_port_t tcp 24999-25003'}
    const first=run(false,opts)
    expect(first.status,first.stderr).toBe(0)
    const both=read(override)
    expect(both).toContain('ListenStream=127.0.0.1:2200\nListenStream=127.0.0.1:25001')
    expect(run(true,{...opts,FAIL_ONCE:'yes'}).status).toBe(44)
    expect(read(override)).toBe(both)
    expect(read(config)).toBe('Port 2200\nPort 25001\n'+original)
    expect(existsSync(join(dir,'labels'))).toBe(false)
  })
  it.each([[50,{LABELS:'other_port_t tcp 25001'}],[43,{KILL_MODE:'control-group'}]] as const)(
    'refuses unsafe migration before writing anything (%i)',(code,options)=>{
      const result=run(false,options)
      expect(result.status,result.stderr).toBe(code)
      expect(read(config)).toBe(original)
      for(const file of [override,'labels','restarted'])expect(existsSync(join(dir,file))).toBe(false)
    })
})
