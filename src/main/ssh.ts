import { ForwardingAgent } from './forwardingAgent'
import { SshLogin } from './sshLogin'
import { loginChannelErrors } from './rdpLogin'
import { accountLoginKeys, isFidoReference } from '../shared/vault'
import { confirmFirewallConnection, sshConnectionEnvironment } from './firewallActivation'
import { atShellPrompt, runTerminalCommand, withVerifiedTerminalScript, type TerminalCapture } from './terminalOperations'
import { terminalOperationScript, parseOperationResult, runOperation, type SupervisorRow } from './operations'
import { reviewedInstall, databaseActionScript, officialInstallScript, runRootInstall, removeCommand, softwareProduct } from './softwareInstall'
import type { SoftwareRemoval, SoftwareSelection } from '../shared/software'
import type { DatabaseAction } from '../shared/dockerDatabase'
import type { OpsInput, OpsKind, OpsResponse } from '../shared/operations'
import { followManagedLog } from './managedLog'
import { sudoNamespace, SudoAgent } from './sudoAgent'
import { SoftwareSudoAgent, type ElevationKeys } from './softwareSudoAgent'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'
import type { DocumentStore } from './workspaceDatabase'
import { Client, type ConnectConfig, type SFTPWrapper, type ClientChannel } from 'ssh2'
import { randomBytes, randomUUID } from 'node:crypto'
import { sshFingerprint } from './sshSessionBinding'
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Host } from '../shared/model'
import { yubikeyInsertPrompt, yubikeyTouchPrompt, type Credentials, type ElevationStage, type SshEvent, type SessionMode, type SessionState } from '../shared/ssh'
import { foregroundShellUid, existingAccountScript, listAuthorizedAccountKeys, loginAccountAdminEnabled } from './terminalAccount'
import { authenticateSshPort, probeSshPort } from './sshPortMigration'
import { initializationUsed } from './sshInitialization'
import { rootLoginPolicy } from './rootLoginPolicy'
import { execute, isRootSession, listLinuxUsers, removeLinuxUser, terminalCleanupScript, checkCleanupResult, LinuxAccountOperations, type TerminalRunner, type RootDraft } from './linuxAccount'
import { ROOT_SESSION_REQUIRED, validLinuxUsername, type InitializedLogin, type LinuxAccountInput, type LinuxAccountResult, type LinuxUser } from '../shared/linuxAccount'
import { readRemoteSystem } from './remoteSystem'

export class HostTrust {
  private queue = Promise.resolve()
  constructor(private file: string, private confirm: (address: string, fingerprint: string, previous?: string) => Promise<boolean>, private database?:DocumentStore) {}
  async verify(host: Host, key: Buffer): Promise<boolean> {
    const fingerprint = sshFingerprint(key)
    const address = `[${host.address.toLowerCase()}]:${host.port}`
    let accepted = false
    const operation = this.queue.then(async () => {
      let known: Record<string,string> = {}
      try { const value: unknown = JSON.parse(this.database?(this.database.read('known-hosts-v1.json')??'{}'):await readFile(this.file,'utf8')); if (!value || Array.isArray(value) || typeof value !== 'object' || !Object.values(value).every(v => typeof v === 'string')) throw Error(); known = value as Record<string,string> } catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('信任记录读取失败，已阻止连接') }
      if (Object.hasOwn(known,address) && known[address] === fingerprint) { accepted = true; return }
      if (!await this.confirm(address, fingerprint, known[address])) return
      if(this.database){
        const latest:Record<string,string>=JSON.parse(this.database.read('known-hosts-v1.json')??'{}')
        if(latest[address]!==known[address] && latest[address]!==fingerprint)return
        this.database.write('known-hosts-v1.json',JSON.stringify({...latest,[address]:fingerprint}))
        accepted=true;return
      }
      known[address] = fingerprint
      await mkdir(dirname(this.file),{recursive:true})
      await writeFile(this.file+'.tmp',JSON.stringify(known,null,2),{mode:0o600})
      await rename(this.file+'.tmp',this.file)
      accepted = true
    })
    this.queue = operation.catch(() => {})
    await operation
    return accepted
  }
}
interface Session {
  id:string
  forwarding?:ForwardingAgent
  inputLocked?:boolean
  editingInput?:boolean
  promptLine?:string
  capture?:TerminalCapture
  provenHostKeys?: Buffer[]
  logFollow?:{token:string;controller:AbortController}
  supervisorLogs?:Map<string,NonNullable<SupervisorRow['logs']>>
  migratedPort?:number; inputRevision?:number; operations?:Map<OpsKind,AbortController>; portLogin?:{agent?:FidoAgent;sudo?:SudoAgent|SoftwareSudoAgent;target:Host;cancel:()=>void}; clearAuth?:()=>void; terminalAccount?:AbortController; hostKey?:Buffer; sudoAgent?:SudoAgent|SoftwareSudoAgent; accounts?: LinuxAccountOperations; hardware?:FidoAgent; host: Host; mode: SessionMode; client?: Client; channel?: ClientChannel; state: SessionState; cols: number; rows: number; pending: number; inputBytes: number; sftp?: Promise<SFTPWrapper>; systemProbed?: boolean; systemProbe?: AbortController; fail?: (message:string)=>void }
// OpenSSH can negotiate a different host key from the one used when the
// account was enrolled. Only ssh2's session-bound hostkeys-prove results
// may supplement the verified handshake key. Never persist these as trust.
function elevationNamespaces(session:Session, username:string) {
  if(!session.hostKey)throw new Error('缺少当前 SSH 会话的主机密钥')
  return [session.hostKey, ...(session.provenHostKeys ?? [])].map(key=>sudoNamespace(key,username))
}

// Preserve an existing enrollment on reads and edits. The file can select
// an already proven key only. The account script rechecks it before writing.
async function accountNamespace(session:Session, username:string) {
  if(!session.client || !validLinuxUsername(username))throw new Error('账户或服务器身份无效')
  const allowed=elevationNamespaces(session,username)
  if(allowed.length===1)return allowed[0]
  const file='/etc/termdesk-sudo/'+username+'/namespace'
  const {code,output}=await execute(session.client,`if [ -f "${file}" ]; then cat "${file}"; fi`,Buffer.alloc(0),128,5000)
  if(code!==0)throw new Error('无法读取账户的提权配置')
  const registered=output.trim()
  if(!registered)return allowed[0]
  const match=allowed.find(ns=>ns===registered)
  if(!match)throw new Error('无法读取账户的提权配置，当前会话未验证登记的主机密钥')
  return match
}

export class SshSessions {
  private sessions = new Map<string,Session>()
  constructor(private emit: (event: SshEvent) => void, private verify: (host: Host,key: Buffer) => Promise<boolean>, private saveRotatedRoot?: (host:Host,password:string|undefined,login?:InitializedLogin) => Promise<void>, private rootDraft?:(id:string)=>RootDraft, private loginHardware?:(ids:string[],username:string)=>HardwareIdentity|Promise<HardwareIdentity>, private loginSoftware?:(host:Host,id:string)=>Promise<{privateKey:string;passphrase?:string}|{password:string}>, private elevationKeys?:ElevationKeys, private saveSshPort?:(host:Host,port:number)=>Promise<void>) {}
  create(host: Host, mode: SessionMode = 'terminal') {
    if(this.sessions.size>=32)throw new Error('最多同时打开 32 个 SSH 会话')
    const hostId=host.id.replace(/^quick-/,'')
    if(hostId.startsWith('jump-'))throw new Error('旧跳转主机无法直连，请新建 SSH 连接')
    const id=randomUUID()
    this.sessions.set(id,{id,host,mode,state:'idle',cols:100,rows:30,pending:0,inputBytes:0})
    return id
  }
  private get(id: string) { const session=this.sessions.get(id); if (!session) throw new Error('会话不存在或已关闭'); return session }
  private state(id:string,state:SessionState,message:string) {
    const session=this.sessions.get(id)
    if(!session)return
    session.state=state
    if(state==='closed'||state==='error'){
      session.logFollow?.controller.abort()
      session.forwarding?.close()
      session.forwarding=undefined
    }
    if(state==='closed'||state==='error'){session.supervisorLogs=undefined;session.operations?.get('supervisorLog')?.abort();session.operations?.get('logs')?.abort();session.operations?.get('performance')?.abort();this.releaseLogin(session);session.portLogin?.cancel();session.accounts?.close();session.terminalAccount?.abort();session.systemProbe?.abort();session.sudoAgent?.close()}
    if(state==='closed'||state==='error'||state==='connected'){
      session.hardware?.cancel()
      session.hardware=undefined
    }
    this.emit({id,type:'state',state,message})
  }
  private releaseLogin(session:Session) {
    session.clearAuth?.()
    session.clearAuth=undefined
  }
  private detectSystem(id:string,session:Session) {
    if(session.systemProbed||session.state!=='connected'||!session.client)return
    session.systemProbed=true
    const probe=new AbortController();session.systemProbe=probe
    void readRemoteSystem(session.client,probe.signal).then(system=>{
      if(system&&!probe.signal.aborted&&this.sessions.get(id)===session&&session.state==='connected')this.emit({id,type:'system',system})
    }).finally(()=>{if(session.systemProbe===probe)session.systemProbe=undefined}).catch(()=>{/* System metadata must not affect an established connection. */})
  }
  connect(id: string, credentials: Credentials, privateKey?: Buffer, hardware?:HardwareIdentity) {
    const s=this.get(id)
    if (s.client) throw new Error('会话已开始，请创建新会话重连')
    if (s.host.auth === 'key' && !privateKey && !hardware) throw new Error('请选择私钥文件')
    const client = new Client(); s.client=client
    const fail=(message: string) => { if (!this.sessions.has(id) || s.state === 'error' || s.state === 'closed') return; this.state(id,'error',message); client.destroy() }
    s.fail=fail
    if(hardware)s.hardware=new FidoAgent(hardware,()=>{
      this.state(id,'authenticating','请输入 YubiKey 的 FIDO2 PIN')
      this.emit({id,type:'fido-pin'})
    },()=>this.state(id,'authenticating',yubikeyTouchPrompt),()=>this.state(id,'authenticating',hardware?.remoteMessage||yubikeyInsertPrompt))
    this.state(id,'connecting','正在连接服务器')
    const login=new SshLogin(s.hardware?'agent':s.host.auth==='key'?'publickey':'password',s.hardware)
    client.on('error',error=>fail(login.failure(error,s.state)))
    client.on('end',()=>{if(s.state!=='error'&&s.state!=='closed'){this.state(id,'closed','服务器已结束连接，请重新连接');client.destroy()}})
    client.on('close',() => { if (s.state !== 'error' && s.state !== 'closed') this.state(id,'closed','连接已断开') })
    client.on('ready',() => {
      this.releaseLogin(s)
      if (!this.sessions.has(id) || s.state === 'closed' || s.state === 'error') return
      if (s.mode === 'sftp') { this.state(id,'connected','SSH 已认证，等待打开 SFTP'); this.detectSystem(id,s); return }
      this.state(id,'authenticating','认证成功，正在打开终端')
      const pty = {term:'xterm-256color',cols:s.cols,rows:s.rows}
      const receiveShell = (error: Error | undefined, channel: ClientChannel) => {
        if (error) { fail('无法打开远程交互终端'); return }
        if (!this.sessions.has(id) || s.state === 'closed' || s.state === 'error') {channel.destroy();return}
        s.channel=channel
        this.state(id,'connected','已连接')
        s.forwarding?.setEnabled(false)
        const output = (chunk: Buffer) => {
          if(this.sessions.get(id)!==s||s.state!=='connected')return
          if(chunk.length)s.promptLine=((s.promptLine??'')+chunk.subarray(-1024).toString('latin1')).slice(-1024).split('\n').pop()
          // A prompt only signals when to check. Its text never determines the host or UID.
          const prompt=!s.inputLocked && !s.editingInput && !!chunk.length &&
            (atShellPrompt(s.promptLine??'') || chunk.includes('\x1b[?2004h'))
          for(let i=0;i<chunk.length;i+=32768){
            const part=chunk.subarray(i,i+32768)
            s.pending+=part.length
            this.emit({id,type:'data',data:part.toString('base64'),bytes:part.length,
              ...(prompt && i+part.length===chunk.length ? {prompt:true} : {})})
          }
          if(s.pending>262144){channel.pause();channel.stderr.pause()}
        }
        channel.on('data',(chunk:Buffer)=>output(s.capture?.output(chunk)??chunk));channel.stderr.on('data',output)
        channel.on('error',()=>fail('终端通道异常'))
        channel.on('close',()=>{if(s.state!=='error' && s.state!=='closed')this.state(id,'closed','远程终端已退出');client.end()})
        this.detectSystem(id,s)
      }
      const handshakeKey=s.hostKey
      client.once('hostkeys',keys=>{
        if(this.sessions.get(id)!==s || !handshakeKey || s.state==='closed' || s.state==='error')return
        const verified=keys.filter(k=>/^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa)$/.test(k.type)).map(k=>k.getPublicSSH())
        if(verified.some(key=>key.equals(handshakeKey))){
          s.provenHostKeys=verified.filter(key=>!key.equals(handshakeKey)).slice(0,8)
          login.hostProofs=keys.flatMap(key=>{
            const proof=(key as {termdeskProof?:import('./rdpLogin').HostKeyProof}).termdeskProof
            return proof && proof.hostKey===key.getPublicSSH().toString('base64')?[proof]:[]
          })
        }
      })
      if(s.hardware && (hardware?.sudo || login.remoteSudo)){
        const remoteMessage=login.remoteSudo?'请在 Mac 上核对提权请求，输入 PIN 并触摸登录时使用的钥匙。':undefined
        const selected=s.hardware.selectedIdentity
        if(s.hardware.signed && !selected.remoteRoute && !selected.signCard && !login.remoteSudo){
          s.forwarding=new ForwardingAgent(selected,(state,error)=>{
            if(s.state==='connected')this.emit({id,type:'hardware-forwarding',state,error})
          })
        }
        const sudo = new SudoAgent(selected,
          ()=>elevationNamespaces(s,s.host.username),
          stage=>this.emit({id,type:'elevation',stage,remoteMessage}),login.remoteSudo,
          (reason,error)=>{
            const message=reason==='namespace'?'提权请求与当前账户或已验证的服务器密钥不匹配，已拒绝签名':
              error && [...loginChannelErrors.values()].includes(error.message)?error.message:'提权授权未完成，请检查当前 RDP 连接和服务器密钥'
            this.emit({id,type:'elevation-error',message})
          },s.forwarding)
        s.sudoAgent=sudo
        s.hardware.getStream=cb=>sudo.stream(cb)
      }
      const shellOptions = {agentForward:true, env:{}}
      if(s.sudoAgent)client.shell(pty,shellOptions,(error,channel)=>{
        if(error && s.state==='authenticating'){
          s.forwarding?.close()
          s.forwarding=undefined
          if(login.remoteSudo){
            s.sudoAgent?.close()
            s.sudoAgent=undefined
            this.emit({id,type:'elevation-unavailable'})
          }
          client.shell(pty,receiveShell)
        }
        else receiveShell(error,channel)
      })
      else client.shell(pty,receiveShell)
    })
    try {
      let software:SoftwareSudoAgent|undefined
      if (this.elevationKeys && !hardware && privateKey && s.host.auth==='key' && s.mode==='terminal') {
        software=SoftwareSudoAgent.prepare(id,privateKey,credentials.passphrase,this.elevationKeys,
          ()=>s.state==='connected' && s.hostKey ? elevationNamespaces(s,s.host.username) : undefined,
          requestId=>this.emit({id,type:'software-elevation',requestId}))
        s.sudoAgent=software
      }
      const options:ConnectConfig & {registerAuthCleanup(clear:()=>void):void} = {
        ...login.remoteProof({address:s.host.address,port:s.host.port,username:s.host.username,mode:s.mode},()=>s.hostKey),
        registerAuthCleanup:clear=>{s.clearAuth=clear},
        host:s.host.address,port:s.host.port,username:s.host.username,authHandler:login.next,
        ...(s.hardware ? {agent:s.hardware} : s.host.auth==='key' ? {privateKey,passphrase:credentials.passphrase,agent:software} : {password:credentials.password}),
        readyTimeout:120000,keepaliveInterval:15000,keepaliveCountMax:3,
        hostVerifier: (key: Buffer, callback: (valid: boolean) => void) => {
          if(this.sessions.get(id)!==s||s.state==='closed'||s.state==='error'){callback(false);return}
          this.state(id,'verifying','正在校验服务器指纹')
          void this.verify(s.host,key).then(ok=>{if(!this.sessions.has(id)||s.state==='closed'||s.state==='error'){callback(false);return}if(!ok){fail('已取消服务器身份确认');callback(false);return}s.hostKey=Buffer.from(key);this.state(id,'authenticating','正在进行身份验证');callback(true)}).catch(error=>{fail(error instanceof Error ? error.message : '服务器身份验证失败');callback(false)})
        }
      }
      try { client.connect(options) }
      finally { options.password=undefined; options.privateKey=undefined; options.passphrase=undefined }
    } catch {fail('无法启动 SSH 连接，请检查私钥格式和口令')}
  }
  elevationHost(id:string){const s=this.get(id);return s.portLogin?.target??s.host}
  answerElevation(id:string,requestId:string,password:string|null){
    const s=this.get(id)
    const agent=s.portLogin?.sudo??s.sudoAgent
    if(!(agent instanceof SoftwareSudoAgent))throw new Error('当前会话没有普通密钥提权请求')
    return agent.answer(requestId,password)
  }
  setHardwareForwarding(id:string,enabled:boolean){
    const session=this.get(id)
    if(typeof enabled!=='boolean'||!session.forwarding||session.state!=='connected'||!session.channel)
      throw new Error('当前会话未建立本地硬件钥匙代理通道')
    const cancelled=!enabled && session.forwarding.waitingForKey
    session.forwarding.setEnabled(enabled)
    return cancelled
  }
  answerForwarding(id:string,request:string,answer:'confirm'|'cancel'|'pin',pin?:string){
    const session=this.get(id)
    if(session.state!=='connected'||!session.forwarding)throw new Error('本次 SSH 会话已结束')
    const cancelled=answer==='cancel' && session.forwarding.waitingForKey
    session.forwarding.answer(request,answer,pin)
    return cancelled
  }
  waitingForKey(id:string){
    const session=this.sessions.get(id)
    return !!(session?.forwarding?.waitingForKey || session?.hardware?.waitingForKey || session?.portLogin?.agent?.waitingForKey ||
      (session?.portLogin?.sudo instanceof SudoAgent && session.portLogin.sudo.waitingForKey) ||
      (session?.sudoAgent instanceof SudoAgent && session.sudoAgent.waitingForKey))
  }
  submitPin(id:string,pin:string){
    const session=this.get(id)
    if(session.portLogin){
      if(!pin)session.portLogin.cancel()
      else if(session.portLogin.sudo instanceof SudoAgent)session.portLogin.sudo.submitPin(pin)
      else session.portLogin.agent?.submitPin(pin)
      return
    }
    if(session.state==='connected' && session.sudoAgent instanceof SudoAgent){session.sudoAgent.submitPin(pin);return}
    if(!session.hardware)throw new Error('YubiKey 认证已结束')
    session.hardware.submitPin(pin)
  }
  // OS session changes must also stop the FIDO helper waiting on a device.
  // Established connections no longer own a login agent.
  cancelHardwareLogin(){
    for(const session of this.sessions.values()){
      session.forwarding?.setEnabled(false)
      if(session.hardware && !session.sudoAgent)session.fail?.('系统已锁定，YubiKey 登录已取消，请重新连接')
    }
  }
  lock(){
    for(const session of this.sessions.values()){
      session.forwarding?.setEnabled(false)
      session.logFollow?.controller.abort()
    }
    for(const session of this.sessions.values()){session.inputRevision=(session.inputRevision??0)+1;session.supervisorLogs=undefined;session.operations?.get('supervisorLog')?.abort();session.operations?.get('logs')?.abort();session.operations?.get('performance')?.abort();session.operations?.get('softwareInstall')?.abort();session.operations?.get('applyTuning')?.abort();session.operations?.get('directories')?.abort();session.operations?.get('firewall')?.abort();session.operations?.get('apply')?.abort();session.portLogin?.cancel();session.terminalAccount?.abort();session.sudoAgent?.cancel();session.hardware?.clearPin()}
  }
  write(id: string,data: string) {
    const s=this.get(id);if(s.state!=='connected'||!s.channel)throw new Error('终端尚未连接')
    if(s.inputLocked)throw new Error('正在执行运维操作，终端输入已暂停')
    if (data && !/^\x1b\[[IO]$/.test(data)) {
      s.inputRevision = (s.inputRevision ?? 0) + 1
      s.editingInput=!/[\r\n\x03\x04\x1a]$/.test(data)
      s.promptLine=''
    }
    const bytes=Buffer.byteLength(data);if(bytes>65536||s.inputBytes+bytes>262144)throw new Error('输入过多，请稍后重试')
    const failed=()=>{s.fail?.('终端通道已失效，请重新连接');return new Error('终端通道已失效，请重新连接')}
    if(s.channel.destroyed||s.channel.writable===false)throw failed()
    s.inputBytes+=bytes
    try{s.channel.write(data,(error?:Error|null)=>{s.inputBytes=Math.max(0,s.inputBytes-bytes);if(error&&this.sessions.get(id)===s)failed()})}
    catch{s.inputBytes=Math.max(0,s.inputBytes-bytes);throw failed()}
  }
  resize(id: string,cols: number,rows: number){const s=this.get(id);s.cols=cols;s.rows=rows;if(s.state==='connected')s.channel?.setWindow(rows,cols,0,0)}
  ack(id: string,bytes: number){const s=this.sessions.get(id);if(!s)return;s.pending=Math.max(0,s.pending-bytes);if(s.pending<131072){s.channel?.resume();s.channel?.stderr.resume()}}
  close(id: string){const s=this.sessions.get(id);if(!s)return;this.state(id,'closed','连接已关闭');this.sessions.delete(id);s.channel?.destroy();s.client?.destroy()}
  host(id:string){return {...this.get(id).host}}
  private async verifyPortLogin(id:string,session:Session,port:number,username:string,ids:string[],existing=false,admin=false) {
    if(!session.hostKey || session.state!=='connected')throw new Error('SSH 登录验证会话不可用')
    const selected=accountLoginKeys(ids)
    const identity=isFidoReference(selected[0]) ? await this.loginHardware?.(selected,username) : undefined
    if(this.sessions.get(id)!==session||session.state!=='connected')throw new Error('SSH 登录验证会话不可用')
    const progress=(stage:ElevationStage)=>this.emit({id,type:'elevation',stage,remoteMessage:identity?.remoteMessage,login:username+'@'+session.host.address+':'+port})
    const agent=identity ? new FidoAgent(identity,()=>progress('pin'),()=>progress('touch'),()=>progress('insert')) : undefined
    const controller=new AbortController()
    session.sudoAgent?.pause()
    const loginHost:Host=existing ? session.host : {...session.host,port,username,auth:'key'}
    let sudo:SudoAgent|SoftwareSudoAgent|undefined
    const verification:NonNullable<Session['portLogin']>={agent,target:loginHost,cancel:()=>{sudo?.cancel();agent?.cancel();controller.abort()}}
    session.portLogin=verification
    try {
      const auth=agent ?? await this.loginSoftware?.(loginHost,selected[0])
      if(!auth)throw new Error('SSH 登录验证凭据不可用')
      const namespace=()=>sudoNamespace(session.hostKey!,username)
      if(admin && 'privateKey' in auth && this.elevationKeys){
        const key=Buffer.from(auth.privateKey)
        try{
          sudo=SoftwareSudoAgent.prepare(randomUUID(),key,auth.passphrase,this.elevationKeys,namespace,
            requestId=>this.emit({id,type:'software-elevation',requestId,target:{username,port}}))
        }finally{key.fill(0)}
      }
      const forward=agent??(sudo instanceof SoftwareSudoAgent?sudo:undefined)
      if(admin && !forward)throw new Error('验证提权需要使用支持签名的 SSH 密钥')
      await authenticateSshPort(session.host,port,username,session.hostKey,auth,controller.signal,admin&&forward ? {
        agent:forward,ready:()=>{
          if(agent){
            const signer=new SudoAgent(agent.selectedIdentity,namespace,progress)
            sudo=signer
            agent.getStream=cb=>signer.stream(cb)
          }
          verification.sudo=sudo
        }
      }:undefined)
    } finally {
      sudo?.close()
      session.portLogin=undefined
      session.sudoAgent?.resume()
      if(agent)progress('closed')
    }
  }
  private checkTerminalRevision(session: Session, revision: number | undefined) {
    if (session.state !== 'connected' || session.inputRevision !== revision)
      throw new Error('终端正在使用或会话已变化，请回到原主机后重试')
  }
  private async checkOperationTarget(session: Session, kind?: OpsKind) {
    const { inputRevision, client, channel } = session
    if (!client || !channel || session.state !== 'connected') throw new Error('请先连接 SSH 终端')
    const uid = await foregroundShellUid(client)
    if (session.state !== 'connected' || session.client !== client || session.channel !== channel)
      throw new Error('SSH 会话已变化，请重新连接后重试')
    if (kind !== 'terminalStatus' && kind !== 'supervisorLog' && kind !== 'logs') this.checkTerminalRevision(session,inputRevision)
    return uid
  }
  private setInputLock(session:Session,locked:boolean) {
    session.inputLocked=locked
    this.emit({id:session.id,type:'terminal-input-lock',locked})
  }
  private async withRootTerminal<T>(session:Session,revision:number|undefined,signal:AbortSignal,action:(run:TerminalRunner)=>Promise<T>,timeout=120000) {
    const {client,channel}=session
    if(!client||!channel||session.inputLocked)throw new Error('终端正在执行其他操作，请稍后重试')
    const idle=()=>{
      signal.throwIfAborted()
      this.checkTerminalRevision(session,revision)
      if(session.inputBytes||session.editingInput||!atShellPrompt(session.promptLine??''))
        throw new Error('请先完成当前输入，回到空白的 root 提示符后重试')
    }
    idle()
    // Acquire synchronously before staging. Every user write is rejected, never queued.
    this.setInputLock(session,true)
    try {
      return await action(async(script,connection)=>{
        idle()
        if(connection)script=await sshConnectionEnvironment(client,session.migratedPort)+'\n'+script
        return withVerifiedTerminalScript(client,session.host.username,script,signal,async command=>{
          if(await this.checkOperationTarget(session)!=='0')throw new Error(ROOT_SESSION_REQUIRED)
          idle()
          session.promptLine=''
          try {
            return await runTerminalCommand(channel,signal,command,capture=>{session.capture=capture},timeout)
          } finally {session.capture=undefined}
        })
      })
    } finally {this.setInputLock(session,false)}
  }
  private async accountSession(id: string) {
    const session = this.get(id)
    if (session.mode !== 'terminal' || session.state !== 'connected' || !session.client) throw new Error('请先连接 SSH 终端')
    const foreground=await this.checkOperationTarget(session)
    const saveRoot = this.saveRotatedRoot
    if (!saveRoot || !this.rootDraft) throw new Error('主机凭据库不可用')
    session.accounts ??= new LinuxAccountOperations((password,login) => saveRoot(session.host,password,login), {
      current:session.host.port,probe:(port,username,key)=>probeSshPort(session.host,port,username,key,session.hostKey!),
      login:(port,username,ids,existing,admin)=>this.verifyPortLogin(id,session,port,username,ids,existing,admin),
      verifyAdminSession:()=>this.verifyAdminSession(session),
      migrated:port=>{session.migratedPort=port;session.host={...session.host,port}},
      savePort:async port=>{
        session.terminalAccount?.signal.throwIfAborted()
        if (!this.saveSshPort) throw new Error('主机凭据库不可用')
        await this.saveSshPort(session.host,port)
      }
    },this.rootDraft(id))
    return {operations: session.accounts, client: session.client,foreground}
  }
  async isRootSession(id:string){return isRootSession((await this.accountSession(id)).client)}
  async loginAccountAdminEnabled(id:string) {
    const session=this.get(id)
    if(session.state!=='connected' || !session.client || !session.hostKey) throw new Error('请先连接 SSH 终端')
    const user=session.host.username
    await this.checkOperationTarget(session)
    return loginAccountAdminEnabled(session.client,user,await accountNamespace(session,user))
  }
  async listAuthorizedAccountKeys(id:string) {
    const session=this.get(id), {client}=await this.accountSession(id)
    return listAuthorizedAccountKeys(client,session.host.username)
  }
  private async runElevatedAccount<T>(session:Session, client:Client, action:(run:TerminalRunner)=>Promise<T>) {
    if (!session.channel || !session.hostKey || session.terminalAccount) throw new Error('当前终端不可用或正在配置账户')
    const revision=session.inputRevision, controller=new AbortController()
    session.terminalAccount=controller
    try {
      if(!await isRootSession(client))return await this.withRootTerminal(session,revision,controller.signal,action)
      const run:TerminalRunner=async (script,portChange)=>{
        controller.signal.throwIfAborted()
        if (portChange) script=await sshConnectionEnvironment(client,session.migratedPort)+'\n'+script
        this.checkTerminalRevision(session,revision)
        controller.signal.throwIfAborted()
        return execute(client,'exec /bin/sh -s',Buffer.from(script),2*1024*1024,120000)
      }
      return await action(run)
    } finally {session.terminalAccount=undefined}
  }
  async configureLoginAccount(id:string, username:string, keys:string[], admin:boolean, change?:import('../shared/linuxAccount').AccountKeyChange) {
    const session=this.get(id)
    const {client,foreground}=await this.accountSession(id)
    if(foreground!=='0')throw new Error(ROOT_SESSION_REQUIRED)
    if(username!==session.host.username || username==='root')
      throw new Error('请在当前 SSH 登录账号的终端配置已有账户')
    const {code,output}=await this.runElevatedAccount(session,client,async run=>{
      const {users}=await listLinuxUsers(client)
      const user=users.find(item=>item.username===username && item.status==='ok')
      if(!user)throw new Error('请选择当前登录的本地普通账户')
      return run(existingAccountScript(username,String(user.uid),keys,admin,await accountNamespace(session,username),change))
    })
    if (code===20) throw new Error(ROOT_SESSION_REQUIRED)
    if (code===36) throw new Error('公钥或权限配置已变化，请刷新并核对服务器状态')
    if (code===37) throw new Error('请至少保留一把原有的普通登录公钥')
    if (code===38) throw new Error('请先为另一把密钥配置并验证提权权限，再移除最后一把提权密钥')
    if (code===35) throw new Error('DSA 密钥不支持此账户的提权策略')
    if (change && code===31) throw new Error('未能核对账户身份或提权配置，请刷新后重试')
    if (change && code===32) throw new Error('服务器正在处理其他账户操作，请稍后重试')
    if (code!==0 && change) throw new Error('账户变更未全部确认，请刷新并核对 SSH 公钥和提权授权')
    if (code!==0) throw new Error('账户配置未完成：'+(output.slice(-300) || '退出码 '+code))
    // Existing grants included for sudo setup are not new login selections.
    if(change?.addedIds?.length && !session.host.id.startsWith('quick-')){
      const credentialIds=accountLoginKeys(change.addedIds)
      const {port}=session.host
      try {
        await this.verifyPortLogin(id,session,port,username,credentialIds)
        if(this.sessions.get(id)!==session||session.state!=='connected'||!this.saveRotatedRoot)
          throw new Error('登录验证会话已结束')
        await this.saveRotatedRoot(session.host,undefined,{username,port,credentialIds})
      } catch(error){
        throw new Error('服务器公钥已更新，主机登录凭据未切换。'+(error instanceof Error?error.message:'请检查登录验证和凭据库'))
      }
    }
  }
  private supervisorRows(session:Session, rows:SupervisorRow[]) {
    const paths:NonNullable<Session['supervisorLogs']>=new Map()
    const result=rows.map(({logs,...row})=>{
      if(logs)paths.set(row.name,logs)
      return row
    })
    session.supervisorLogs=paths
    return result
  }
  async operation(id:string,kind:OpsKind,input:unknown) {
    const session=this.get(id)
    if(session.mode!=='terminal'||session.state!=='connected'||!session.client)throw new Error('请先连接 SSH 终端')
    if(kind==='terminalStatus'){
      if(session.inputLocked)return {restricted:false}
      try {
        const foreground=await this.checkOperationTarget(session,kind)
        // su may have already spawned a root shell while its startup scripts
        // are still running. Wait for a usable prompt before refreshing tools.
        const starting=foreground==='0' && session.host.username!=='root' &&
          session.editingInput===false && !atShellPrompt(session.promptLine??'')
        return {restricted:false,root:foreground==='busy'||starting?undefined:foreground==='0'}
      } catch {
        session.logFollow?.controller.abort()
        return {restricted:true}
      }
    }
    if(kind==='stopManagedLog'){
      const watch=session.logFollow
      if(watch && watch.token===(input as OpsInput['stopManagedLog'])?.token)watch.controller.abort()
      return true
    }
    const tasks=session.operations??=new Map()
    const serviceChange = kind === 'databaseMetrics' || kind === 'nginxSiteWrite' || kind === 'nginxSiteRead' || kind === 'nginxAction' || kind === 'dockerContainerAction' || kind === 'supervisorProcessAction' || kind === 'serviceAction' || kind === 'writeSupervisorConfig' || kind === 'updateSupervisorConfig'
    const taskKey = kind === 'setZoneTarget' ? 'apply' : (kind === 'softwareRemove' || kind === 'dockerDatabase' || serviceChange) ? 'softwareInstall' : kind
    if(kind==='performance'||kind==='unitConfig'||kind==='softwareVersions'||kind==='softwareInventory')tasks.get(taskKey)?.abort()
    else if(tasks.has(taskKey))throw new Error('该工具正在执行，请稍后重试')
    const controller=new AbortController()
    let following=false
    const logRequest=kind==='supervisorLog'||kind==='logs'
    if(logRequest){
      session.logFollow?.controller.abort()
      const token=(input as OpsInput['supervisorLog'|'logs'])?.token
      if(typeof token==='string' && /^[a-f0-9-]{36}$/.test(token)){
        session.logFollow={token,controller}
        controller.signal.addEventListener('abort',()=>{
          if(session.logFollow?.controller===controller)session.logFollow=undefined
        },{once:true})
      }
    }
    tasks.set(taskKey,controller)
    try {
      // These reads always refer to the SSH connection, even inside a nested shell.
      const client=session.client
      if(kind==='performance'||kind==='network'||kind==='mounts')
        return await runOperation(client,kind,input,controller.signal)
      const revision=session.inputRevision
      if(kind==='directories'){
        try{return await runOperation(client,kind,input,controller.signal)}
        catch(error){
          if(!(error instanceof Error)||!/permission denied|access denied/i.test(error.message))throw error
          if(session.host.username==='root')throw error
        }
      }
      const uid=await this.checkOperationTarget(session,kind)
      controller.signal.throwIfAborted()
      const elevated=uid==='0' && session.host.username!=='root'
      const rootOperation=async <K extends OpsKind>(name:K,payload:unknown,logFile?:string)=>{
        const script=terminalOperationScript(name,payload,logFile)
        const firewall=name==='apply'||name==='firewall'||name==='setZoneTarget'
        return this.withRootTerminal(session,revision,controller.signal,async run=>{
          const result=await run(script,firewall)
          if(result.code)throw new Error('运维操作未完成，请核对远端状态')
          return parseOperationResult<OpsResponse[K]>(result.output)
        },firewall?180000:120000)
      }
      if(kind==='directories'){
        if(!elevated)throw new Error('目录权限不足，请在原主机切换至 root 后再扫描')
        return await rootOperation(kind,input)
      }
      if (kind === 'softwareInventory') {
        const inventory=await runOperation(client,kind,undefined,controller.signal)
        if(elevated && inventory.databases?.permissionDenied)
          return {...await rootOperation(kind,undefined),terminalRoot:true}
        return {...inventory,terminalRoot:uid==='0'}
      }
      const serviceDetails=kind==='containers'||kind==='logs'||kind==='supervisorServices'||kind==='supervisorLog'||kind==='readSupervisorConfig'
      if(serviceDetails){
        try{
          if(kind==='supervisorServices')return this.supervisorRows(session,await runOperation(session.client,kind,input,controller.signal))
          if(logRequest){
            const watch=session.logFollow
            const follow=async(source:string|{id:string;lines:number})=>{
              if(!watch || !session.client)return false
              const {token}=watch
              following=await followManagedLog(session.client,source,controller.signal,
                text=>this.emit({id,type:'managed-log',token,text}),
                ()=>{
                  if(session.logFollow===watch)session.logFollow=undefined
                  this.emit({id,type:'managed-log',token})
                })
              controller.signal.throwIfAborted()
              return following
            }
            if(kind==='logs'){
              const snapshot=await runOperation(session.client,kind,input,controller.signal)
              const {id:container,lines}=input as OpsInput['logs']
              if(snapshot?.running && await follow({id:container,lines}))return {...snapshot,following:true}
              return snapshot
            }
            const {process,stream}=(input??{}) as OpsInput['supervisorLog']
            const path=stream==='stdout'||stream==='stderr'?session.supervisorLogs?.get(process)?.[stream]:undefined
            if(typeof path==='string' && path.startsWith('/') && path.length<=4096 && await follow(path))return {following:true}
            return await runOperation(session.client,kind,input,controller.signal,path)
          }
          return await runOperation(session.client,kind,input,controller.signal)
        }catch(error){
          if(!(error instanceof Error)||!/permission denied|permissionerror|access denied/i.test(error.message))throw error
          if(!elevated)throw error
          // Never take the PTY for an automatic log subscription.
          if(logRequest && (input as {token?:string})?.token)throw new Error('自动跟随需要 SSH 登录账号有日志读取权限，请暂停跟随后手动刷新')
          if(kind==='supervisorServices')return this.supervisorRows(session,await rootOperation(kind,input))
          const {process,stream}=(input??{}) as OpsInput['supervisorLog']
          const path=kind==='supervisorLog'?session.supervisorLogs?.get(process)?.[stream]:undefined
          return await rootOperation(kind,input,path)
        }
      }
      if(kind==='firewall'){
        const info=await runOperation(client,kind,undefined,controller.signal)
        return elevated && info.permissionDenied ? await rootOperation(kind,undefined) : info
      }
      if(kind==='nginxOverview' && elevated){
        const overview=await runOperation(client,kind,input,controller.signal)
        if(!overview.config && /permission denied|access denied|权限不足|拒绝访问/i.test(overview.error))
          return await rootOperation(kind,input)
        return overview
      }
      if(kind==='tuning'||kind==='tuningLimits'||kind==='applyTuning') {
        const payload={...(input as object),login:session.host.username}
        if(kind==='tuning'){
          const info=await runOperation(client,kind,payload,controller.signal)
          return {...info,root:uid==='0'}
        }
        if(kind==='applyTuning' && uid!=='0')throw new Error(ROOT_SESSION_REQUIRED)
        if(elevated && (kind==='applyTuning'||(input as {unit?:string})?.unit))return await rootOperation(kind,payload)
        this.checkTerminalRevision(session,revision)
        return await runOperation(client,kind,payload,controller.signal)
      }
      if(serviceChange || kind==='softwareInstall' || kind==='dockerDatabase' || kind==='apply' || kind==='setZoneTarget'){
        if(uid!=='0')throw new Error(ROOT_SESSION_REQUIRED)
        if(elevated && (serviceChange||kind==='setZoneTarget'))return await rootOperation(kind,input)
        this.checkTerminalRevision(session,revision)
        controller.signal.throwIfAborted()
      }
      if(kind==='softwareRemove'){
        const inventory=await runOperation(client,'softwareInventory',undefined,controller.signal)
        return {command:removeCommand(input as SoftwareRemoval,inventory)}
      }
      const install=async(script:string,label:string)=>{
        if(elevated){
          const result=await this.withRootTerminal(session,revision,controller.signal,
            run=>run("exec /usr/bin/python3 -I -u - <<'TD_SOFTWARE'\n"+script+"\nTD_SOFTWARE\n"),1800000)
          if(kind==='softwareInstall'&&result.output)this.emit({id,type:'software-install-output',text:result.output.slice(-8192)})
          if(result.code!==0)throw new Error(label+'失败（退出码 '+result.code+'）')
          return
        }
        await runRootInstall(client,script,controller.signal,text=>{
          if(kind==='softwareInstall')this.emit({id,type:'software-install-output',text})
        },label)
      }
      if(kind==='dockerDatabase'){
        await install(databaseActionScript(input as DatabaseAction),'数据库容器操作')
        return {completed:true}
      }
      if(kind==='softwareInstall'){
        const product=softwareProduct(input)
        const catalog=await runOperation(client,'softwareVersions',{product},controller.signal)
        const script=officialInstallScript(reviewedInstall(input as SoftwareSelection,catalog))
        if(await this.checkOperationTarget(session)!=='0')throw new Error(ROOT_SESSION_REQUIRED)
        this.checkTerminalRevision(session,revision)
        await install(script,'软件安装')
        return {installed:true}
      }
      if (kind === 'apply') {
        const request=input as OpsInput['apply']
        const token=request?.enable===true ? randomBytes(32).toString('hex') : undefined
        if(token && !session.hostKey)throw new Error('缺少当前 SSH 主机指纹，无法验证启用后的连接')
        const result=elevated?await rootOperation('apply',{...request,token}):await runOperation(client,'apply',{...request,token},controller.signal)
        if(token && !result.error)await confirmFirewallConnection(client,session.host,session.hostKey!,token,controller.signal)
        return result
      }
      return await runOperation(client,kind,input,controller.signal)
    }
    finally{
      if(!following && session.logFollow?.controller===controller)session.logFollow=undefined
      if(tasks.get(taskKey)===controller)tasks.delete(taskKey)
    }
  }
  cancelScan(id:string){this.get(id).operations?.get('directories')?.abort()}
  async listLinuxUsers(id:string){
    const session=this.get(id)
    const list=await listLinuxUsers((await this.accountSession(id)).client)
    const login=list.users.find(user=>user.username===session.host.username)
    if(login?.status==='ok') login.status='login'
    return list
  }
  async removeLinuxUser(id:string,user:LinuxUser,directRoot:boolean){
    const session=this.get(id), {client}=await this.accountSession(id)
    if (user.username===session.host.username) throw new Error('当前 SSH 登录账号正在使用')
    if(await this.checkOperationTarget(session)!=='0')throw new Error(ROOT_SESSION_REQUIRED)
    if(directRoot && await isRootSession(client))return removeLinuxUser(client,user)
    await this.runElevatedAccount(session,client,async run=>{
      const {code}=await run(terminalCleanupScript(user))
      checkCleanupResult(code)
    })
  }
  private async verifyAdminSession(target:Session) {
    for(const other of this.sessions.values()){
      if(!other.client || other.mode!=='terminal' || other.state!=='connected' || !other.hostKey?.equals(target.hostKey!) ||
        other.host.address!==target.host.address || other.host.port!==target.host.port || other.host.username==='root')continue
      if(!await isRootSession(other.client) && await this.checkOperationTarget(other)==='0')return
    }
    throw new Error('请先在本窗口用普通账号登录同一主机并提权到 root，保留该会话后再限制 root 登录')
  }
  async initializationUsed(id:string){
    const session=this.get(id)
    const client=session.client
    if(session.state!=='connected'||!client||session.mode!=='terminal')throw new Error('请先连接 SSH 终端')
    await this.checkOperationTarget(session)
    return initializationUsed(script=>execute(client,'exec /bin/sh -s',Buffer.from(script),128,5000))
  }
  async rootLoginPolicy(id:string){
    const {client,foreground}=await this.accountSession(id)
    const session=this.get(id)
    if(foreground!=='0')throw new Error(ROOT_SESSION_REQUIRED)
    if(!await isRootSession(client))return this.runElevatedAccount(session,client,run=>rootLoginPolicy(run,undefined,session.migratedPort))
    return rootLoginPolicy(script=>execute(client,script,Buffer.alloc(0)),undefined,session.migratedPort)
  }
  async createAccount(id: string, input: LinuxAccountInput, publicKeys: string[]) {
    const {operations, client,foreground} = await this.accountSession(id)
    const session=this.get(id)
    if (foreground!=='0') throw new Error(ROOT_SESSION_REQUIRED)
    if (input.mode==='terminal' && input.username===session.host.username) throw new Error('新用户名不能与当前登录账户相同')
    if ((input.mode==='port'||input.mode==='maintenance') && input.username!==session.host.username) throw new Error('请使用当前登录账户验证新端口')
    const create=(run?:TerminalRunner)=>{
      const apply=()=>operations.create(client,input,publicKeys,sudoNamespace(session.hostKey!,input.username),run)
      if(input.mode===undefined || input.mode==='initialize'||('oneClick' in input && input.oneClick)){
        return operations.initializeOnce(run??(script=>execute(client,'exec /bin/sh -s',Buffer.from(script))),apply)
      }
      return apply()
    }
    const revision=session.inputRevision
    if (input.mode!=='terminal' && !session.migratedPort && await isRootSession(client)) {
      this.checkTerminalRevision(session,revision)
      return create()
    }
    return this.runTerminalMigration(session,client,create)
  }
  private async runTerminalMigration(session:Session,client:Client,action:(run:TerminalRunner)=>Promise<LinuxAccountResult>) {
    return this.runElevatedAccount(session,client,action)
  }
  async enableAccountSu(id: string, username: string) {
    const {operations,client,foreground}=await this.accountSession(id)
    const session=this.get(id)
    if(foreground!=='0')throw new Error(ROOT_SESSION_REQUIRED)
    const revision=session.inputRevision
    const namespace=await accountNamespace(session,username)
    this.checkTerminalRevision(session,revision)
    return this.runElevatedAccount(session,client,run=>operations.enableSu(client,username,namespace,run))
  }
  async retryAccountKey(id: string, username: string, rootPassword: string, port?:number) {
    const {operations, client,foreground} = await this.accountSession(id)
    const session=this.get(id)
    if (foreground!=='0') throw new Error(ROOT_SESSION_REQUIRED)
    if (!operations.terminalPending) return operations.retry(client,username,rootPassword)
    return this.runTerminalMigration(session,client,run=>operations.retry(client,username,rootPassword,run,port))
  }
  getSftp(id: string): Promise<SFTPWrapper> {
    const session = this.get(id), client = session.client
    if (session.state !== 'connected' || !client) throw new Error('请先连接 SSH 会话')
    if (session.sftp) return session.sftp
    const pending = new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((error, channel) => {
        if (error) { reject(new Error('服务器未提供 SFTP 服务')); return }
        if (session.state !== 'connected') { channel.end(); reject(new Error('SSH 会话已断开')); return }
        channel.on('error', () => {})
        channel.once('close', () => { if (session.sftp === pending) session.sftp = undefined })
        resolve(channel)
      })
    })
    session.sftp = pending
    void pending.catch(() => { if (session.sftp === pending) session.sftp = undefined })
    return pending
  }
  hasActive(){return [...this.sessions.values()].some(s=>!['idle','closed','error'].includes(s.state))}
  closeAll(){for(const id of this.sessions.keys())this.close(id)}
}
