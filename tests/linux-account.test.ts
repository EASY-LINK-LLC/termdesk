import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { PassThrough } from 'node:stream'
import type { Client, ClientChannel } from 'ssh2'
import { describe, expect, it, vi } from 'vitest'
import { initializationUsed } from '../src/main/sshInitialization'
import { portCommand } from '../src/main/sshPortMigration'
import { initialSshPort } from '../src/shared/linuxAccount'
import { LinuxAccountOperations, validateAccountInput, isRootSession, listLinuxUsers, removeLinuxUser } from '../src/main/linuxAccount'

const input = {username:'fixture', rootPassword:'r4nd0m!Q'.repeat(5), sudo:true, credentialId:'fido:'+'a'.repeat(64)}
const portAccess = {current:22,login:async()=>{},probe:async()=>{}}
const ns = 'termdesk-sudo-'+'a'.repeat(64)
const publicKey = 'sk-ssh-ed25519@openssh.com AQID'
function remote(...replies: {code:number; output?:string}[]) {
  const commands: string[] = [], inputs: string[] = [], portCodes:number[]=[]
  const allowInputs:string[]=[], allowReplies:{code:number;output?:string}[]=[]
  const client = Object.assign(new EventEmitter(), {
    exec(command: string, callback: (error: null, stream: ClientChannel) => void) {
      const stream = Object.assign(new EventEmitter(), {
        stderr: new PassThrough(),
        end(bytes: Buffer) {
          const allow=command==='exec /bin/sh -s' && bytes.toString().includes('policy=allowUsers')
          if(allow)allowInputs.push(bytes.toString())
          else {commands.push(command);inputs.push(bytes.toString())}
          const reply = allow ? allowReplies.shift() ?? {code:0,output:'unchanged'}
            : command.startsWith('new=') ? {code:portCodes.shift() ?? 0} : replies.shift()
          if (!reply) throw Error('unexpected remote operation')
          queueMicrotask(() => {
            if (reply.output) stream.emit('data',Buffer.from(reply.output))
            stream.emit('close',reply.code)
          })
        }
      })
      callback(null,stream as unknown as ClientChannel)
    }
  })
  return {client:client as unknown as Client, commands, inputs, portCodes, allowInputs, allowReplies}
}

function accountOperations(...args: [ConstructorParameters<typeof LinuxAccountOperations>[0], ConstructorParameters<typeof LinuxAccountOperations>[1]]) {
  let value=''
  return new LinuxAccountOperations(...args,{save:password=>{value=password},read:()=>value,clear:()=>{value=''}})
}

describe('Linux account shortcut', () => {
  it('rejects an already claimed machine and never runs the action if its status is unknown',async()=>{
    const operations=accountOperations(vi.fn(),portAccess),create=vi.fn()
    for(const reply of [{code:0,output:'used'},{code:71,output:''},{code:0,output:'unexpected'}]){
      await expect(operations.initializeOnce(async()=>reply,create)).rejects.toThrow('初始化')
    }
    expect(create).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform==='win32')('allows only one concurrent claim and recognizes legacy provisioning without a username or port heuristic',async()=>{
    let script=''
    await initializationUsed(async value=>{script=value;return {code:0,output:'available'}},true)
    expect(spawnSync('sh',['-n'],{input:script}).status).toBe(0)
    const result=spawnSync('sh',['-s'],{encoding:'utf8',input:`
set -eu
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/etc/termdesk-sudo/operator" "$dir/etc/pam.d"
cd "$dir"
cat > probe <<'SCRIPT'
${script.replaceAll('/etc','./etc').replaceAll('$(id -u)','0')}
SCRIPT
sh probe > a & one=$!
sh probe > b & two=$!
wait "$one";wait "$two"
cat a b | sort
rmdir etc/termdesk-initialized
touch etc/pam.d/termdesk-sudo-operator
for f in uid namespace signers; do echo fixture > "etc/termdesk-sudo/operator/$f"; done
sh probe
touch etc/termdesk-sudo/operator/standalone
sh probe
`})
    expect(result.status,result.stderr).toBe(0)
    expect(result.stdout.trim().split('\n')).toEqual(['available','used','used','available'])
  })

  it('checks the selected keys before creating the account and releases a failed one-click claim',async()=>{
    const ssh=remote({code:34}),save=vi.fn(),probe=vi.fn()
    const ops=accountOperations(save,{...portAccess,probe})
    const run=vi.fn(async(_script:string)=>({code:0,output:'available'}))
    await expect(ops.initializeOnce(run,()=>ops.create(ssh.client,input,[publicKey],ns))).rejects.toThrow(/FIDO2.*未创建账号/)
    expect(run.mock.calls[1][0]).toContain('action=release')
    expect(ssh.commands).toHaveLength(1)
    expect(ssh.commands[0]).not.toContain(publicKey)
    expect(ssh.inputs[0]).toBe(publicKey+'\n')
    expect(save).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    if(process.platform==='win32')return
    const script=ssh.commands[0]
    const start=script.indexOf('checked=0'),end=script.indexOf('useradd -p')
    expect(start).toBeGreaterThan(0)
    expect(start).toBeLessThan(end)
    // Run only the read-only validation block, with a simulated server parser.
    const check=script.slice(start,end).replace('ssh-keygen -lf -','mock_keygen')
    const parse=(outcome:string,data:string)=>spawnSync('sh',['-c',`mock_keygen() { cat >/dev/null; ${outcome}; }\n${check}`],{input:data,encoding:'utf8'})
    expect(parse('return 1',publicKey+'\n').status).toBe(34)
    expect(parse('return 0',publicKey+'\n').status).toBe(34)
    expect(parse('return 1','ssh-ed25519 AQID\n').status).toBe(35)
    expect(parse('echo valid','').status).toBe(36)
    const ok=parse('echo valid',publicKey+'\n')
    expect(ok.status).toBe(0)
    expect(ok.stdout).toBe('')
  })

  it('reports the key failure stage for terminal and direct retries without leaking server output',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:53,output:'private server output'},{code:56})
    const ops=accountOperations(vi.fn(),portAccess)
    const first=await ops.create(ssh.client,input,[publicKey],ns)
    expect(first).toMatchObject({pendingStep:'keys',detail:expect.stringContaining('authorized_keys')})
    expect(first.detail).not.toContain('private server output')
    expect(await ops.retry(ssh.client,input.username,'')).toMatchObject({pendingStep:'keys',detail:expect.stringContaining('FIDO2')})
    expect(ssh.commands.filter(cmd=>cmd.includes('useradd -p'))).toHaveLength(1)
    const terminal=accountOperations(vi.fn(),portAccess)
    const request={username:input.username,mode:'terminal' as const,sudo:false,credentialId:input.credentialId}
    await expect(terminal.create(ssh.client,request,[publicKey],ns,async()=>({code:34,output:''}))).rejects.toThrow(/FIDO2.*未创建账号/)
    const result=await terminal.create(ssh.client,request,[publicKey],ns,async()=>({code:51,output:'TD_UID=1001'}))
    expect(result).toMatchObject({pendingStep:'keys',detail:expect.stringContaining('主目录')})
  })

  it('hands a failed key installation to account management without changing the port, policy or password',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:1},{code:0},{code:0})
    const save=vi.fn(),ops=accountOperations(save,portAccess)
    const result=await ops.initializeOnce(async()=>({code:0,output:'available'}),()=>ops.create(ssh.client,{
      ...input,mode:'initialize',port:25222,rootPolicy:'no'
    },[publicKey],ns))
    expect(result).toMatchObject({pendingStep:'keys',recoveryTool:'accounts',port:22})
    expect((await ops.retry(ssh.client,input.username,'')).pendingStep).toBeUndefined()
    expect(ssh.commands.join(' ')).not.toMatch(/sshd_config|PermitRootLogin|&& chpasswd/)
    expect(save).toHaveBeenCalledWith(undefined,expect.objectContaining({port:22}))
  })

  it('routes only the local save to password retry and releases an unused claim on preflight failure',async()=>{
    const run=vi.fn().mockResolvedValue({code:0,output:'available'})
    const save=vi.fn().mockRejectedValueOnce(Error('locked')).mockResolvedValue(undefined)
    const ssh=remote({code:22},{code:0}),ops=accountOperations(save,portAccess)
    await expect(ops.initializeOnce(run,()=>ops.create(ssh.client,input,[publicKey],ns))).rejects.toThrow('账户已存在')
    expect(run.mock.calls[1][0]).toContain('action=release')
    const result=await ops.initializeOnce(run,()=>ops.create(ssh.client,{mode:'maintenance',oneClick:true,username:'root',sudo:false,rootPassword:input.rootPassword},[],ns))
    expect(result).toMatchObject({pendingStep:'save',recoveryTool:'password'})
    expect(await ops.retry(ssh.client,'root','')).toMatchObject({passwordSaved:true})
    expect(ssh.commands.filter(c=>c.endsWith('&& chpasswd'))).toHaveLength(1)
  })

  it('changes only the root password and retries a failed local save without rotating again',async()=>{
    const ssh=remote({code:0})
    const save=vi.fn().mockRejectedValueOnce(Error('locked')).mockResolvedValue(undefined)
    const operations=accountOperations(save,portAccess)
    const request={mode:'maintenance' as const,username:'root',sudo:false as const,rootPassword:input.rootPassword}
    expect(await operations.create(ssh.client,request,[],ns)).toMatchObject({pendingStep:'save',maintenance:true})
    expect(await operations.retry(ssh.client,'root','')).toMatchObject({passwordSaved:true})
    expect(ssh.commands).toHaveLength(1)
    expect(ssh.commands[0]).toMatch(/&& chpasswd$/)
    expect(ssh.commands[0]).not.toContain(input.rootPassword)
    expect(save).toHaveBeenLastCalledWith(input.rootPassword,undefined)
  })

  it('keeps the password and login policy unchanged when switching just the login',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0})
    const save=vi.fn(), login=vi.fn()
    const operations=accountOperations(save,{...portAccess,login})
    const request={mode:'initialize' as const,username:'devops',port:22,sudo:false,credentialId:input.credentialId,rotateRoot:false as const}
    expect((await operations.create(ssh.client,request,[publicKey],ns)).pendingStep).toBeUndefined()
    expect(ssh.commands.join(' ')).not.toMatch(/chpasswd|PermitRootLogin|sshd_config/)
    expect(login).toHaveBeenCalledWith(22,'devops',[input.credentialId])
    expect(save).toHaveBeenCalledWith(undefined,{username:'devops',port:22,credentialIds:[input.credentialId]})
  })

  it('requires an elevated alternative before restricting root and rejects unsupported policy values',async()=>{
    const ssh=remote({code:0,output:'prohibit-password'})
    const save=vi.fn(), verifyAdminSession=vi.fn().mockRejectedValueOnce(Error('no alternative')).mockResolvedValue(undefined)
    const operations=accountOperations(save,{...portAccess,verifyAdminSession})
    const request={mode:'maintenance' as const,username:'root',sudo:false as const,rootPolicy:'prohibit-password' as const}
    await expect(operations.create(ssh.client,{...request,rootPolicy:'bad' as never},[],ns)).rejects.toThrow('策略')
    await expect(operations.create(ssh.client,request,[],ns)).rejects.toThrow('no alternative')
    expect(ssh.commands).toHaveLength(0)
    expect(await operations.create(ssh.client,request,[],ns)).toMatchObject({rootPolicy:'prohibit-password'})
    expect(ssh.commands).toHaveLength(1)
    expect(ssh.commands[0]).not.toMatch(/useradd|chpasswd|firewall-cmd/)
    expect(save).not.toHaveBeenCalled()
  })

  it('requires verified login and sudo even without moving the SSH listener before restricting root',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0},{code:0},{code:0,output:'no'})
    const save=vi.fn(), login=vi.fn().mockRejectedValueOnce(Error('sudo unavailable')).mockResolvedValue(undefined)
    const operations=accountOperations(save,{...portAccess,login})
    const request={...input,mode:'initialize' as const,port:22,rootPolicy:'no' as const}
    await expect(operations.create(ssh.client,{...request,sudo:false},[publicKey],ns)).rejects.toThrow('提权')
    expect(await operations.create(ssh.client,request,[publicKey],ns)).toMatchObject({pendingStep:'verify',detail:'sudo unavailable'})
    expect(login).toHaveBeenCalledWith(22,input.username,[input.credentialId],false,true)
    expect(save).not.toHaveBeenCalled()
    expect(ssh.inputs.join('')).not.toContain(input.rootPassword)
    expect(ssh.commands.join(' ')).not.toContain('PermitRootLogin')
    expect(await operations.retry(ssh.client,input.username,'')).toMatchObject({passwordSaved:true,rootPolicy:'no'})
    expect(ssh.commands.filter(c=>c.includes('useradd -p'))).toHaveLength(1)
  })

  it('retries only the whitelist update before the first probe and saving the new login',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0})
    const save=vi.fn(),probe=vi.fn()
    const ops=accountOperations(save,{...portAccess,probe})
    ssh.allowReplies.push({code:66,output:'untrusted'},{code:0,output:'source'})
    const result=await ops.initializeOnce(async()=>({code:0,output:'available'}),()=>ops.create(ssh.client,{
      mode:'initialize',username:'devops',port:22,rotateRoot:false,credentialId:input.credentialId,sudo:false
    },[publicKey],ns))
    expect(result).toMatchObject({pendingStep:'allowUsers',recoveryTool:'accounts',detail:expect.stringContaining('Match')})
    expect(probe).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(await ops.retry(ssh.client,'devops','')).toMatchObject({allowUsers:'source',keyStatus:'installed'})
    expect(ssh.allowInputs).toEqual(Array(2).fill(expect.stringContaining('user=devops\nuid=1001')))
    expect(ssh.commands.filter(c=>c.includes('useradd -p'))).toHaveLength(1)
    expect(probe).toHaveBeenCalledOnce()
    expect(save).toHaveBeenCalledOnce()
  })

  it('can migrate just the root SSH port without changing the password or policy',async()=>{
    const ssh=remote(), login=vi.fn(),savePort=vi.fn(),save=vi.fn()
    const ops=accountOperations(save,{...portAccess,login,savePort})
    const result=await ops.create(ssh.client,{mode:'port',username:'root',port:25222,sudo:false,credentialId:input.credentialId},[],ns)
    expect(result).toMatchObject({portOnly:true,portSaved:true})
    expect(login).toHaveBeenCalledWith(25222,'root',[input.credentialId],true)
    expect(savePort).toHaveBeenCalledWith(25222)
    expect(save).not.toHaveBeenCalled()
    expect(ssh.commands.every(s=>s.startsWith('new=25222'))).toBe(true)
    expect(ssh.allowInputs).toHaveLength(0)
  })

  it('creates through the elevated terminal without touching the root draft, login binding or port', async () => {
    const save=vi.fn(), draft={save:vi.fn(),read:vi.fn(),clear:vi.fn()}, probe=vi.fn(), login=vi.fn()
    const ops=new LinuxAccountOperations(save,{...portAccess,probe,login},draft)
    const {client,commands}=remote()
    const account={mode:'terminal' as const,username:input.username,sudo:false,credentialId:input.credentialId}
    const run=vi.fn(async (script:string)=>{
      const parsed=spawnSync('sh',['-n'],{input:script,encoding:'utf8'})
      expect(parsed.status,parsed.stderr).toBe(0)
      if(script.includes('policy=allowUsers'))return {code:0,output:'added'}
      expect(script).toContain('useradd ')
      expect(script).toContain('runuser -u fixture')
      expect(script).not.toMatch(/chpasswd|sshd_config|visudo -cf/)
      return {code:0,output:'TD_UID=1002'}
    })
    expect(await ops.create(client,account,[publicKey],ns,run)).toMatchObject({username:'fixture',keyStatus:'installed',sudo:false,port:22})
    expect(probe).toHaveBeenCalledWith(22,'fixture',publicKey)
    expect(commands).toEqual([])
    for (const fn of [save,login,draft.save,draft.read,draft.clear]) expect(fn).not.toHaveBeenCalled()
    await expect(ops.create(client,{...account,username:'root'},[publicKey],ns,run)).rejects.toThrow('普通账户')
    await expect(ops.create(client,account,[publicKey],ns,async()=>({code:22,output:''}))).rejects.toThrow('已存在')
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenLastCalledWith(expect.stringContaining('uid=1002'),true)
  })

  it('pins retries to the created UID and never repeats useradd, installed keys or completed sudo setup', async () => {
    const probe=vi.fn().mockRejectedValueOnce(new Error('probe')).mockResolvedValue(undefined)
    const ops=accountOperations(vi.fn(),{...portAccess,probe})
    const {client}=remote()
    const account={mode:'terminal' as const,username:input.username,sudo:true,credentialId:input.credentialId}
    const codes=[39,40,0]
    const run=vi.fn(async (script:string)=>{
      const parsed=spawnSync('sh',['-n'],{input:script,encoding:'utf8'})
      expect(parsed.status,parsed.stderr).toBe(0)
      if(script.includes('policy=allowUsers'))return {code:0,output:'unchanged'}
      expect(script).toContain('visudo -cf')
      return {code:codes.shift()!,output:'TD_UID=1002'}
    })
    expect(await ops.create(client,account,[publicKey],ns,run)).toMatchObject({pendingStep:'keys'})
    await expect(ops.retry(client,'other','',run)).rejects.toThrow('没有可重试')
    expect(await ops.retry(client,input.username,'',run)).toMatchObject({pendingStep:'sudo'})
    expect(await ops.retry(client,input.username,'',run)).toMatchObject({pendingStep:'verify'})
    expect((await ops.retry(client,input.username,'',run)).pendingStep).toBeUndefined()
    expect(run).toHaveBeenCalledTimes(4)
    for (const [script] of run.mock.calls.slice(1)) {
      expect(script).not.toContain('useradd ')
      expect(script).toContain('uid=1002')
    }
    expect(run.mock.calls[2][0]).not.toContain('runuser -u fixture')
  })

  it('changes just the port after su and re-verifies login before retrying the cutover',async()=>{
    const save=vi.fn(), login=vi.fn().mockRejectedValueOnce(new Error('验证失败')), savePort=vi.fn()
    const ops=accountOperations(save,{...portAccess,savePort,login})
    const {client,commands}=remote()
    const stages:string[]=[]
    const run=async (script:string)=>{
      expect(script).not.toMatch(/useradd|chpasswd/)
      stages.push(script.split('\n')[1])
      return {code:stages.length===2?44:0,output:''}
    }
    const account={mode:'port' as const,username:'operator',port:25222,credentialId:input.credentialId,sudo:false as const}
    await expect(ops.create(client,{...account,port:19999},[],ns,run)).rejects.toThrow('20000')
    expect(await ops.create(client,account,[],ns,run)).toMatchObject({portOnly:true,pendingStep:'verify'})
    expect(stages).toEqual(['final=0'])
    expect(savePort).not.toHaveBeenCalled()
    expect(await ops.retry(client,'operator','',run)).toMatchObject({pendingStep:'finish'})
    expect(savePort).toHaveBeenCalledWith(25222)
    expect((await ops.retry(client,'operator','',run)).pendingStep).toBeUndefined()
    expect(savePort).toHaveBeenCalledOnce()
    expect(stages).toEqual(['final=0','final=1','final=1'])
    expect(login).toHaveBeenCalledTimes(3)
    expect(save).not.toHaveBeenCalled()
    expect(commands).toEqual([])
  })

  it('accepts a corrected port after a collision without recreating the account',async()=>{
    const savePort=vi.fn()
    const ops=accountOperations(vi.fn(),{...portAccess,savePort})
    const {client}=remote()
    const scripts:string[]=[]
    const run=async (script:string)=>{
      scripts.push(script)
      if(script.includes('policy=allowUsers'))return {code:0,output:'added'}
      return {code:script.startsWith('new=22232')?42:0,output:'TD_UID=1003'}
    }
    const account={mode:'terminal' as const,username:'operator',port:22232,credentialId:input.credentialId,sudo:false}
    expect(await ops.create(client,account,[publicKey],ns,run)).toMatchObject({pendingStep:'port',port:22232})
    await expect(ops.retry(client,'operator','',run,1024)).rejects.toThrow('端口')
    expect(await ops.retry(client,'operator','',run,22233)).toMatchObject({port:22233,keyStatus:'installed'})
    expect(scripts.filter(s=>s.includes('useradd '))).toHaveLength(1)
    expect(scripts.filter(s=>s.includes('policy=allowUsers'))).toEqual([expect.stringContaining('port=22233\n')])
    expect(savePort).toHaveBeenCalledWith(22233)
  })

  it('retries only the failed key installation on the original account', async () => {
    const session = accountOperations(async()=>{},portAccess), ssh = remote({code:0,output:'1001'},{code:1},{code:0},{code:0},{code:0})
    expect(await session.create(ssh.client,input,[publicKey],ns)).toMatchObject({username:'fixture',sudo:true,keyStatus:'retry'})
    await expect(session.retry(ssh.client,'root',input.rootPassword)).rejects.toThrow('没有可重试')
    expect(await session.retry(ssh.client,'fixture',input.rootPassword)).toMatchObject({keyStatus:'installed'})
    expect(ssh.commands[2]).toBe(ssh.commands[1])
    expect(ssh.inputs).toEqual([publicKey+'\n', publicKey+'\n', publicKey+'\n',publicKey+'\n','','root:'+input.rootPassword+'\n',''])
    expect(ssh.commands.join('\n')).not.toContain(input.rootPassword)
    await expect(session.retry(ssh.client,'fixture',input.rootPassword)).rejects.toThrow('没有可重试')
  })

  it('registers all selected keys and keeps their order across a retry', async () => {
    const save=vi.fn().mockResolvedValue(undefined),probe=vi.fn().mockResolvedValue(undefined)
    const session = accountOperations(save,{...portAccess,probe})
    const ssh = remote({code:0,output:'1001'},{code:1},{code:0},{code:0},{code:0})
    const backupId = 'fido:'+'b'.repeat(64), backupKey = 'sk-ssh-ed25519@openssh.com BAUG'
    const ids = [input.credentialId, backupId]
    const request = {...input,credentialId:undefined,credentialIds:[...ids,backupId]}
    expect(await session.create(ssh.client, request, [publicKey,backupKey],ns)).toMatchObject({credentialIds:ids,keyStatus:'retry'})
    expect(await session.retry(ssh.client, input.username,input.rootPassword)).toMatchObject({credentialIds:ids,keyStatus:'installed'})
    expect(save).toHaveBeenCalledWith(input.rootPassword,expect.objectContaining({credentialIds:ids}))
    expect(probe.mock.calls.map(call=>call[2])).toEqual([publicKey,backupKey])
    expect(ssh.inputs.slice(1,3)).toEqual(Array(2).fill([publicKey,backupKey,''].join('\n')))
  })

  it.each([true,false])('enrolls all selected login keys for sudo (include hardware: %s)', async (mixed) => {
    const softwareId='00000000-0000-4000-a000-000000000001', softwareKey='ssh-ed25519 AQID'
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0},{code:0})
    const save=vi.fn(),login=vi.fn(),probe=vi.fn()
    const session=accountOperations(save,{...portAccess,login,probe})
    const software2='00000000-0000-4000-a000-000000000002',hardware2='fido:'+'c'.repeat(64)
    const ids=mixed ? [softwareId,hardware2,software2,input.credentialId] : [software2,softwareId]
    const selected=mixed ? [softwareKey,'sk-ssh-ed25519@openssh.com BAUG','ssh-ed25519 CQgH',publicKey] : ['ssh-ed25519 CQgH',softwareKey]
    const expected=mixed ? [hardware2,input.credentialId] : [software2]
    const request={...input,port:22,credentialId:undefined,credentialIds:ids}
    expect(await session.create(ssh.client,request,selected,ns)).toMatchObject({keyStatus:'installed',credentialIds:ids,credentialId:expected[0]})
    expect(probe.mock.calls.map(call=>call[2])).toEqual(mixed?[selected[1],selected[3]]:[selected[0]])
    expect(login).toHaveBeenCalledWith(22,input.username,expected)
    expect(save).toHaveBeenCalledWith(input.rootPassword,{username:input.username,port:22,credentialIds:expected})
    expect(ssh.inputs.slice(1,3)).toEqual(Array(2).fill(selected.join('\n')+'\n'))
  })

  it('rejects a missing or invalid selection before creating an account', async () => {
    const ssh = remote()
    const ids = [input.credentialId,'fido:'+'b'.repeat(64)]
    const session = accountOperations(async()=>{},portAccess)
    await expect(session.create(ssh.client,{...input,credentialId:undefined,credentialIds:ids},[publicKey],ns)).rejects.toThrow('YubiKey')
    expect(() => validateAccountInput({...input,credentialIds:ids},22)).toThrow()
    expect(() => validateAccountInput({...input,credentialId:undefined,credentialIds:['bad']},22)).toThrow()
    expect(ssh.commands).toHaveLength(0)
  })

  it('rejects overlapping submits and stops at an existing account', async () => {
    const session = accountOperations(async()=>{},portAccess), ssh = remote({code:22})
    const first = session.create(ssh.client,input,[publicKey],ns)
    await expect(session.create(ssh.client,input,[publicKey],ns)).rejects.toThrow('正在处理')
    await expect(first).rejects.toThrow('账户已存在')
    expect(ssh.commands).toHaveLength(1)
  })

  it('requires a FIDO2 public key before changing either account', async () => {
    const ssh = remote()
    await expect(accountOperations(async()=>{},portAccess).create(ssh.client,{...input,credentialId:undefined},[],ns)).rejects.toThrow('YubiKey')
    expect(ssh.commands).toHaveLength(0)
  })

  it('rotates root only after sudo setup succeeds and retries just the unfinished stage', async () => {
    const ssh = remote({code:0,output:'1001'},{code:0},{code:1},{code:0},{code:1},{code:0})
    const operation = accountOperations(async()=>{},portAccess)
    expect(await operation.create(ssh.client,input,[publicKey],ns)).toMatchObject({pendingStep:'sudo',keyStatus:'installed'})
    expect(ssh.inputs.join('')).not.toContain(input.rootPassword)
    expect(await operation.retry(ssh.client,input.username,input.rootPassword)).toMatchObject({pendingStep:'root'})
    expect((await operation.retry(ssh.client,input.username,input.rootPassword)).pendingStep).toBeUndefined()
    expect(ssh.commands[6]).toBe(ssh.commands[5])
  })

  it('can initialize a key-only account without granting sudo', async () => {
    const ssh = remote({code:0,output:'1001'},{code:0},{code:0})
    const result = await accountOperations(async()=>{},portAccess).create(ssh.client,{...input,sudo:false},[publicKey],ns)
    expect(result).toMatchObject({sudo:false,keyStatus:'installed'})
    expect(ssh.inputs).toEqual([publicKey+'\n',publicKey+'\n','','root:'+input.rootPassword+'\n',''])
  })

  it('retries local persistence with the confirmed password without rotating it again',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0})
    const attempts:string[]=[]
    const operation=accountOperations(async password=>{
      attempts.push(password!)
      if(attempts.length===1)throw Error('fixture save failure')
    },portAccess)
    expect(await operation.create(ssh.client,{...input,sudo:false},[publicKey],ns)).toMatchObject({pendingStep:'save'})
    expect(await operation.retry(ssh.client,input.username,'x'+input.rootPassword)).toMatchObject({pendingStep:'save'})
    expect((await operation.retry(ssh.client,input.username,'')).pendingStep).toBeUndefined()
    expect(attempts).toEqual([input.rootPassword,input.rootPassword])
    expect(ssh.commands.filter(command=>command.endsWith('&& chpasswd'))).toHaveLength(1)
  })

  it.each([22, 22223])('verifies the edited endpoint before switching from port %i',async current=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0})
    const probe=vi.fn().mockRejectedValueOnce(Error('blocked')).mockResolvedValue(undefined)
    const save=vi.fn().mockResolvedValue(undefined)
    const operation=accountOperations(save,{...portAccess,current,probe})
    const result=await operation.create(ssh.client,{...input,sudo:false,port:25003},[publicKey],ns)
    expect(result).toMatchObject({port:25003,pendingStep:'verify'})
    expect(save).not.toHaveBeenCalled()
    expect(ssh.inputs.join('')).not.toContain(input.rootPassword)
    expect((await operation.retry(ssh.client,input.username,input.rootPassword)).pendingStep).toBeUndefined()
    expect(probe).toHaveBeenCalledWith(25003,input.username,publicKey)
    expect(save).toHaveBeenCalledWith(input.rootPassword,{port:25003,username:input.username,credentialIds:[input.credentialId]})
    expect(ssh.commands.at(-1)).toContain('final=1')
  })

  it('keeps the old listener and original credentials when signed login fails after a successful public-key probe',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0})
    const save=vi.fn()
    const login=vi.fn().mockRejectedValueOnce(Error('签名失败')).mockResolvedValue(undefined)
    const operation=accountOperations(save,{...portAccess,login})
    expect(await operation.create(ssh.client,{...input,sudo:false,port:25003},[publicKey],ns)).toMatchObject({pendingStep:'verify',detail:'签名失败'})
    expect(ssh.commands.join(' ')).not.toMatch(/final=1|&& chpasswd/)
    expect(save).not.toHaveBeenCalled()
    expect((await operation.retry(ssh.client,input.username,'')).pendingStep).toBeUndefined()
    expect(login).toHaveBeenCalledWith(25003,input.username,[input.credentialId])
    expect(ssh.commands.at(-1)).toContain('final=1')
  })

  it('keeps a firewall conflict at the port stage, before SSH verification',async()=>{
    const ssh=remote({code:0,output:'1001'},{code:0})
    ssh.portCodes.push(46)
    const login=vi.fn(), probe=vi.fn()
    const operation=accountOperations(vi.fn(),{...portAccess,login,probe})
    expect(await operation.create(ssh.client,{...input,sudo:false,port:25003},[publicKey],ns)).toMatchObject({pendingStep:'port',detail:expect.stringContaining('防火墙')})
    expect(probe).not.toHaveBeenCalled()
    expect(login).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform==='win32')('generates valid shell for both firewall migration phases',()=>{
    for(const final of [false,true]){
      const result=spawnSync('sh',['-n'],{input:portCommand(25003,final),encoding:'utf8'})
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
    }
  })

  it.each([[22, 22232], [22223, 22223], [2222, 2222]])('suggests the initial target for port %i', (current, target)=>{
    expect(initialSshPort(current)).toBe(target)
  })

  it.each([22, 2222, 22223, 34567, 65535])('keeps the active port %i and skips all listener changes',async current=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0})
    const probe=vi.fn().mockResolvedValue(undefined),save=vi.fn().mockResolvedValue(undefined)
    const operation=accountOperations(save,{...portAccess,current,probe})
    await expect(operation.create(ssh.client,{...input,port:65536},[publicKey],ns)).rejects.toThrow('20000–59999')
    expect(ssh.commands).toHaveLength(0)
    const result=await operation.create(ssh.client,{...input,sudo:false,port:current},[publicKey],ns)
    expect(result.pendingStep).toBeUndefined()
    expect(probe.mock.calls).toEqual([[current,input.username,publicKey]])
    expect(save).toHaveBeenCalledWith(input.rootPassword,expect.objectContaining({port:current}))
    expect(ssh.commands).toHaveLength(3)
    expect(ssh.commands.join(' ')).not.toMatch(/sshd_config|systemctl|firewall-cmd|ufw/)
  })

  it.each([44,48])('retries listener or firewall cleanup (exit %i) after credentials are saved',async failure=>{
    const ssh=remote({code:0,output:'1001'},{code:0},{code:0})
    ssh.portCodes.push(42,0,failure,0)
    const save=vi.fn().mockResolvedValue(undefined)
    const operation=accountOperations(save,portAccess)
    const partial=await operation.create(ssh.client,{...input,sudo:false},[publicKey],ns)
    expect(partial.pendingStep).toBe('finish')
    if (failure===48) expect(partial.detail).toContain('旧 SSH 监听已关闭')
    expect(save).toHaveBeenCalledTimes(1)
    const done=await operation.retry(ssh.client,input.username,'')
    expect(done.pendingStep).toBeUndefined()
    expect(done.port).toBe(partial.port)
    expect(save).toHaveBeenCalledTimes(1)
    expect(ssh.commands.filter(command=>command.endsWith('&& chpasswd'))).toHaveLength(1)
  })

  it('admits the five supported distributions by exact os-release ID before making changes',async()=>{
    const ssh=remote({code:21})
    const operation=accountOperations(async()=>{},portAccess)
    await expect(operation.create(ssh.client,input,[publicKey],ns)).rejects.toThrow('不支持当前系统')
    const command=ssh.commands[0]
    const gate=command.slice(command.indexOf('case "$ID"'),command.indexOf('esac')+4)
    expect(ssh.commands).toHaveLength(1)
    if (process.platform==='win32') return
    for (const id of ['debian','ubuntu','centos','rocky','fedora','rhel','almalinux','arch','linuxmint','']) {
      const {status}=spawnSync('sh',['-c',gate],{env:{ID:id,ID_LIKE:'debian rhel'}})
      expect(status).toBe(['debian','ubuntu','centos','rocky','almalinux'].includes(id)?0:21)
    }
  })

  it('enables su for an enrolled account without rotating passwords or reinstalling its keys', async () => {
    const ssh = remote({code:29}, {code:0})
    const operations = accountOperations(async()=>{},portAccess)
    await expect(operations.enableSu(ssh.client, '-invalid', ns)).rejects.toThrow()
    await expect(operations.enableSu(ssh.client, 'fixture', ns)).rejects.toThrow('尚未')
    await operations.enableSu(ssh.client, 'fixture', ns)
    expect(ssh.inputs).toEqual(['',''])
    expect(ssh.commands[1]).toContain('upgrade_sudo=yes')
    expect(ssh.commands[1]).toContain('--clear-groups --no-new-privs')
    expect(ssh.commands[1]).not.toMatch(/--init-groups|setsid --wait|od --endian/)
    expect(ssh.commands[1]).not.toMatch(/chpasswd|useradd|authorized_keys/)
  })

  it.each([ [0,22,'账户已存在'], [1,26,'无法检查'] ] as const)(
    'stops before account changes when the username lookup returns %i', async (lookup, code, message) => {
      const ssh = remote({code}), save = vi.fn(), probe = vi.fn()
      const operation = accountOperations(save, {...portAccess,current:2222, probe})
      await expect(operation.create(ssh.client,input,[publicKey],ns)).rejects.toThrow(message)
      expect(ssh.commands).toHaveLength(1)
      expect(ssh.inputs).toEqual([publicKey+'\n'])
      expect(save).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
      if (process.platform === 'win32') return
      // Run the production command after the distro gate with only the lookup available.
      const command = ssh.commands[0]
      const body = command.slice(command.indexOf('esac') + 'esac'.length)
      const stub = `user=fixture; getent() { [ "$*" = "passwd fixture" ] || exit 90; return ${lookup}; }`
      expect(spawnSync('/bin/sh',['-c',stub+'\n'+body],{env:{PATH:''}}).status).toBe(code)
    }
  )

  it('checks the SSH session UID without changing accounts', async () => {
    const ssh = remote({code:0,output:'1001'}, {code:0,output:'0'}, {code:0,output:'unknown'}, {code:1,output:'0'})
    expect(await isRootSession(ssh.client)).toBe(false)
    expect(await isRootSession(ssh.client)).toBe(true)
    await expect(isRootSession(ssh.client)).rejects.toThrow('无法确认')
    await expect(isRootSession(ssh.client)).rejects.toThrow('无法读取')
    expect(ssh.commands).toEqual(Array(4).fill('id -u'))
  })

  it('keeps users visible to a non-root session and rejects an unknown session UID', async()=>{
    const ssh=remote({code:0,output:'1001\nubuntu:1000:/home/ubuntu:ok'}, {code:0,output:'ubuntu:1000:/home/ubuntu:ok'})
    expect(await listLinuxUsers(ssh.client)).toMatchObject({isRoot:false,users:[{username:'ubuntu'}]})
    await expect(listLinuxUsers(ssh.client)).rejects.toThrow('无法确认 SSH 会话权限')
  })

  it('omits system accounts and sends only the chosen account snapshot via standard input',async()=>{
    const ssh=remote({code:0,output:'0\nroot:0:/root:system\ndaemon:1:/usr/sbin:system\nnobody:65534:/nonexistent:system\nold:1001:/home/old:ok'}, {code:31}, {code:0})
    const {isRoot,users}=await listLinuxUsers(ssh.client)
    expect(users.map(u=>u.username)).toEqual(['old'])
    const [old]=users
    expect(isRoot).toBe(true)
    const daemon={...old,username:'daemon',uid:1,home:'/usr/sbin',status:'system' as const}
    await expect(removeLinuxUser(ssh.client,daemon)).rejects.toThrow('普通用户')
    await expect(removeLinuxUser(ssh.client,old)).rejects.toThrow('已变化')
    await removeLinuxUser(ssh.client,old)
    expect(ssh.inputs).toEqual(['','old\n1001\n/home/old\n','old\n1001\n/home/old\n'])
  })

  it('returns an empty cleanup list when the server has only system accounts',async()=>{
    const ssh=remote({code:0,output:'0\nroot:0:/root:system\nbin:2:/bin:system'})
    expect(await listLinuxUsers(ssh.client)).toEqual({isRoot:true,users:[]})
  })

  it('rejects invalid inputs before opening a channel', async () => {
    for (const username of ['-admin','a;b','foo bar','a\nb']) expect(() => validateAccountInput({...input,username},22)).toThrow()
    for (const password of ['', 'a\nb','a\0']) expect(() => validateAccountInput({...input,rootPassword:password},22)).toThrow()
    const ssh = remote()
    await expect(accountOperations(async()=>{},portAccess).create(ssh.client,input,[],ns)).rejects.toThrow('YubiKey')
    expect(ssh.commands).toHaveLength(0)
  })
})
