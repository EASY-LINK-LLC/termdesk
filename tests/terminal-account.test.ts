import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import type { Client, ClientChannel } from 'ssh2'
import shellUid from '../src/main/terminal-shell-uid.sh?raw'
import { describe, expect, it, vi } from 'vitest'
import { installKeyCommand } from '../src/main/linuxAccount'
import * as accountCommands from '../src/main/linuxAccount'
import { existingAccountScript, loginAccountAdminEnabled, terminalIsRoot, withVerifiedTerminalScript } from '../src/main/terminalAccount'

const keys = ['sk-ssh-ed25519@openssh.com AQID', 'sk-ssh-ed25519@openssh.com BAUG']
const namespace = 'termdesk-sudo-' + 'a'.repeat(64)

describe('existing account in the foreground terminal', () => {
  it('passes the complete checksum wrapper as one shell argument', async () => {
    const exec = vi.spyOn(accountCommands,'execute').mockResolvedValue({code:0,output:'/tmp/termdesk-account.abcdefghijkl'})
    try {
      await withVerifiedTerminalScript({} as Client,'devops','true',new AbortController().signal,async command=>{
        const parsed = spawnSync('sh',['-c', `set -- ${command}; printf '%s\\0' "$@"`],{encoding:'utf8'})
        expect(parsed.status).toBe(0)
        expect(parsed.stdout.split('\0')).toEqual(['/bin/sh','-c',expect.stringContaining('sha256sum -c --status || exit 31; /bin/sh "$work"'),'sh','devops',''])
      })
    } finally { exec.mockRestore() }
  })
  it.each(['0','1001','busy','nested-ssh','unverified'])('reads %s through a separate exec channel', async value => {
    const client = Object.assign(new EventEmitter(), {
      exec(cmd:string, open:(e:null, stream:ClientChannel)=>void) {
        expect(cmd).toBe('exec /bin/sh -s')
        const stream = Object.assign(new EventEmitter(), {
          stderr:new PassThrough(),
          end(input:Buffer) {
            expect(input.toString()).toBe(shellUid)
            stream.emit('data',Buffer.from(value+'\n'))
            stream.emit('close',0)
          }
        })
        open(null,stream as unknown as ClientChannel)
      }
    })
    const result = terminalIsRoot(client as unknown as Client)
    if (value === 'nested-ssh') await expect(result).rejects.toThrow('嵌套 SSH')
    else if (value === 'unverified') await expect(result).rejects.toThrow('无法确认')
    else expect(await result).toBe(value==='0')
  })

  it.each([
    ['10 7 10 10 1001 bash', '1001'],
    ['10 7 10 20 1001 bash;20 10 20 20 0 su', 'busy'],
    ['10 7 10 21 1001 bash;20 10 20 21 0 su;21 20 21 21 0 bash', '0'],
    ['10 7 10 32 1001 bash;20 10 20 32 0 su;21 20 21 32 0 bash;31 21 31 32 0 su;32 31 32 32 0 bash', '0'],
    ['10 7 10 30 1001 bash;30 10 30 30 0 vim', 'busy'],
    ['10 7 10 30 1001 bash;30 10 30 30 1001 ssh', 'nested-ssh'],
    ['10 7 10 32 1001 bash;21 10 21 32 0 bash;32 21 32 32 0 ssh;33 21 32 32 0 tee', 'nested-ssh'],
    ['10 7 10 10 1001 bash;30 10 30 10 1001 ssh', '1001'],
    ['10 7 10 30 1001 bash;30 10 30 30 1001 tmux', 'unverified'],
    ['10 7 10 21 1001 bash', 'unknown']
  ])('reads the foreground effective UID from procfs', (rows, expected) => {
    const proc = mkdtempSync(join(tmpdir(), 'termdesk-proc-'))
    function processEntry(row:string, sid:number, tty:number) {
      const [pid, ppid, group, foreground, uid, name] = row.split(' ')
      const dir = join(proc, pid)
      mkdirSync(dir)
      writeFileSync(join(dir, 'stat'), `${pid} (${name}) S ${ppid} ${group} ${sid} ${tty} ${foreground} 0 0\n`)
      writeFileSync(join(dir, 'status'), `Uid:\t1001\t${uid}\t${uid}\t${uid}\n`)
    }
    try {
      for (const row of rows.split(';')) processEntry(row, 10, 34816)
      processEntry('80 70 80 80 0 bash', 80, 34817)
      const script = shellUid.replace('"$PPID"', '7').replace('proc=/proc', 'proc="$TEST_PROC"')
      const probe = spawnSync('sh', ['-s'], {
        input:script,
        env:{...process.env, TEST_PROC:proc}, encoding:'utf8'
      })
      expect(probe.status).toBe(expected === 'unknown' ? 1 : 0)
      expect(probe.stdout.trim()).toBe(expected === 'unknown' ? '' : expected)
    } finally { rmSync(proc, {recursive:true, force:true}) }
  })

  it.each([
    ['operator', true, true],
    ['operator', true, false],
    ['devops', false, false]
  ] as const)('inherits managed keys for %s with sudo=%s and su=%s', async (user, sudoEnabled, suEnabled) => {
    const root = mkdtempSync(join(tmpdir(), 'termdesk-policy-'))
    const base = join(root, 'etc', 'termdesk-sudo', user)
    try {
      for (const path of [base, join(root,'etc/termdesk-sudo/.su'), join(root,'etc/sudoers.d'), join(root,'etc/pam.d')])
        mkdirSync(path, {recursive:true})
      const original = user+' '+keys[0]+'\n'
      writeFileSync(join(base,'uid'), '1000\n')
      writeFileSync(join(base,'namespace'), namespace+'\n')
      writeFileSync(join(base,'signers'), original)
      if (sudoEnabled) {
        writeFileSync(join(root,'etc/sudoers.d/termdesk-'+user), `Defaults:${user} pam_service=termdesk-sudo-${user},pam_login_service=termdesk-sudo-i-${user}\n`)
        writeFileSync(join(root,'etc/pam.d/termdesk-sudo-'+user), `auth required pam_exec.so quiet seteuid /etc/termdesk-sudo/${user}/auth ${user}\n`)
      }
      writeFileSync(join(root,'etc/pam.d/termdesk-su-auth'), '#%PAM-1.0\n')
      writeFileSync(join(root,'etc/pam.d/su'), 'auth substack termdesk-su-auth\n')
      writeFileSync(join(root,'etc/termdesk-sudo/.su/users'), suEnabled ? user+'\n' : 'another-user\n')
      const exec = vi.spyOn(accountCommands, 'execute').mockImplementation(async (_client, _command, input) => {
        const probe = input.toString().replace('uid=$(id -u "$user")','uid=1000')
          .replaceAll('/etc/', './etc/').replace('seteuid ./etc/', 'seteuid /etc/')
        const check = spawnSync('sh', ['-s'], {cwd:root, input:probe, encoding:'utf8'})
        return {code:check.status ?? 1, output:check.stdout}
      })
      try {
        expect(await loginAccountAdminEnabled({} as Client,user,namespace)).toBe(sudoEnabled && suEnabled)
        if (suEnabled) await expect(loginAccountAdminEnabled({} as Client,user,'termdesk-sudo-'+'b'.repeat(64))).rejects.toThrow('无法读取')
      } finally { exec.mockRestore() }
      // Exercise the generated policy and key registration using only fixture files.
      const generated = existingAccountScript(user,'1000',keys,false,namespace)
      const script = 'set -eu\n'+generated.slice(generated.indexOf('\nuser='+user+'\n'))
        .replace(installKeyCommand(user,'1000',keys.length), 'cat > ssh-keys')
        .replaceAll('/etc/', './etc/').replace('seteuid ./etc/', 'seteuid /etc/')
      for (let attempt=0; attempt<2; attempt++) {
        const result = spawnSync('sh', ['-s'], {cwd:root,input:script,encoding:'utf8'})
        expect(result.status,result.stderr).toBe(0)
      }
      expect(readFileSync(join(root,'ssh-keys'),'utf8')).toBe(keys.join('\n')+'\n')
      expect(readFileSync(join(base,'signers'),'utf8')).toBe(original+(suEnabled ? user+' '+keys[1]+'\n' : ''))
      const added = readdirSync(base).filter(name=>name.endsWith('.pub'))
      expect(added).toHaveLength(suEnabled ? 1 : 0)
      if (suEnabled) expect(readFileSync(join(base,added[0]),'utf8').trim()).toBe(keys[1])
    } finally { rmSync(root, {recursive:true,force:true}) }
  })

  it('registers every selected key when an existing account inherits admin rights', () => {
    const software='ssh-ed25519 AQID'
    const script=existingAccountScript('operator','1000',[software,...keys],true,namespace)
    expect(script).toContain(') '+"<<'TERMDESK_PUBLIC_KEYS'\n"+[software,...keys].join('\n'))
    expect(script).toContain(installKeyCommand('operator','1000',3)+" <<'TERMDESK_PUBLIC_KEYS'\n"+software)
    expect(spawnSync('sh',['-n'],{input:existingAccountScript('operator','1000',[software],true,namespace)}).status).toBe(0)
  })

  it('preserves account and login settings and validates the administrative script', () => {
    const script = existingAccountScript('devops','1000',keys,true,namespace)
    expect(spawnSync('sh',['-n'],{input:script}).status).toBe(0)
    expect(script).not.toMatch(/useradd|chpasswd|sshd_config/)
    expect(script).toContain('visudo')
    expect(script).toContain('termdesk-su-auth')
    expect(existingAccountScript('devops','1000',keys,false,namespace)).not.toContain('visudo')
    expect(()=>existingAccountScript('root','0',keys,true,namespace)).toThrow()
    expect(()=>existingAccountScript('devops','1000',['invalid'],true,namespace)).toThrow()
  })
})
