import type {HostProof} from './rdpLogin'
import { SshLogin } from './sshLogin'
import { childRoute, forwardSocket, jumpEndpoint } from './sshJump'
import { accountLoginKeys, isFidoReference } from '../shared/vault'
import { atFirewallShellPrompt, readTerminalFirewall, runTerminalCommand, type FirewallTerminalCapture } from './terminalFirewall'
import { applyInRootTerminal, confirmFirewallConnection, sshConnectionEnvironment } from './firewallActivation'
import { managedTerminalScript, directoryScanScript, parseOperationResult, runOperation, type SupervisorRow } from './operations'
import { reviewedInstall, databaseActionScript, submitSoftwareScript, officialInstallScript, runRootInstall, waitForInstall, removeCommand, softwareProduct } from './softwareInstall'
import type { SoftwareRemoval, SoftwareSelection } from '../shared/software'
import type { DatabaseAction } from '../shared/dockerDatabase'
import type { OpsInput, OpsKind, OpsResponse } from '../shared/operations'
import { followManagedLog } from './managedLog'
import { sudoNamespace, SudoAgent } from './sudoAgent'
import { SoftwareSudoAgent, type ElevationKeys } from './softwareSudoAgent'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'
import type { DocumentStore } from './workspaceDatabase'
import { Client, type ConnectConfig, type SFTPWrapper, type ClientChannel } from 'ssh2'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Host } from '../shared/model'
import { terminalRootRequired, yubikeyInsertPrompt, yubikeyTouchPrompt, type Credentials, type ElevationStage, type SshEvent, type SessionMode, type SessionState } from '../shared/ssh'
import { runTerminalAccountScript, foregroundShellUid, existingAccountScript, listAuthorizedAccountKeys, loginAccountAdminEnabled, terminalIsRoot, withVerifiedTerminalScript } from './terminalAccount'
import { authenticateSshPort, probeSshPort } from './sshPortMigration'
import { initializationUsed } from './sshInitialization'
import { rootLoginPolicy } from './rootLoginPolicy'
import { execute, isRootSession, listLinuxUsers, removeLinuxUser, checkCleanupResult, terminalCleanupScript, LinuxAccountOperations, type TerminalRunner, type RootDraft } from './linuxAccount'
import type { InitializedLogin, LinuxAccountInput, LinuxAccountResult, LinuxUser } from '../shared/linuxAccount'
import { readRemoteSystem } from './remoteSystem'

export class HostTrust {
  private queue = Promise.resolve()
  constructor(private file: string, private confirm: (address: string, fingerprint: string, previous?: string) => Promise<boolean>, private database?:DocumentStore) {}
  async verify(host: Host, key: Buffer, via=''): Promise<boolean> {
    const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
    const address = `[${host.address.toLowerCase()}]:${host.port}`+via
    let accepted = false
    const operation = this.queue.then(async () => {
      let known: Record<string,string> = {}
      try { const value: unknown = JSON.parse(this.database?(this.database.read('known-hosts-v1.json')??'{}'):await readFile(this.file,'utf8')); if (!value || Array.isArray(value) || typeof value !== 'object' || !Object.values(value).every(v => typeof v === 'string')) throw Error(); known = value as Record<string,string> } catch(error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('信任记录读取失败，已阻止连接') }
      if (Object.hasOwn(known,address) && known[address] === fingerprint) { accepted = true; return }
      const label=via?address.replace(/ \([a-f0-9]{64}\)$/,''):address
      if (!await this.confirm(label, fingerprint, known[address])) return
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
  parent?:Session
  route?:string
  logFollow?:{token:string;controller:AbortController}
  supervisorLogs?:Map<string,NonNullable<SupervisorRow['logs']>>
  migratedPort?:number; firewallCapture?:FirewallTerminalCapture; editingInput?:boolean; inputRevision?:number; promptLine?:string; operations?:Map<OpsKind,AbortController>; portLogin?:{agent?:FidoAgent;sudo?:SudoAgent|SoftwareSudoAgent;target:Host;cancel:()=>void}; clearAuth?:()=>void; shellRootVerified?:boolean; terminalAccount?:AbortController; hostKey?:Buffer; sudoAgent?:SudoAgent|SoftwareSudoAgent; accounts?: LinuxAccountOperations; hardware?:FidoAgent; host: Host; mode: SessionMode; client?: Client; channel?: ClientChannel; state: SessionState; cols: number; rows: number; pending: number; inputBytes: number; sftp?: Promise<SFTPWrapper>; systemProbed?: boolean; systemProbe?: AbortController; fail?: (message:string)=>void }
export class SshSessions {
  private sessions = new Map<string,Session>()
  constructor(private emit: (event: SshEvent) => void, private verify: (host: Host,key: Buffer,via?:string) => Promise<boolean>, private saveRotatedRoot?: (host:Host,password:string|undefined,login?:InitializedLogin) => Promise<void>, private rootDraft?:(id:string)=>RootDraft, private loginHardware?:(ids:string[])=>HardwareIdentity, private loginSoftware?:(host:Host,id:string)=>Promise<{privateKey:string;passphrase?:string}|{password:string}>, private elevationKeys?:ElevationKeys, private saveSshPort?:(host:Host,port:number)=>Promise<void>) {}
  create(host: Host, mode: SessionMode = 'terminal',via?:string) {
    if(this.sessions.size>=32)throw new Error('最多同时打开 32 个 SSH 会话')
    const parent=via===undefined?undefined:this.get(via)
    const hostId=host.id.replace(/^quick-/,'')
    let route:string|undefined
    if(parent){
      if(!parent.client||!parent.hostKey||parent.state!=='connected'||parent.mode!=='terminal'||mode!=='terminal')throw new Error('上一跳 SSH 会话不可用')
      route=childRoute(parent.host,parent.hostKey,parent.route)
      if(!hostId.startsWith('jump-'+route+'-'))throw new Error('SSH 跳转路径已变化，请从上一台主机重新连接')
    }else if(hostId.startsWith('jump-'))throw new Error('该主机需要通过原跳板连接，请先登录上一台服务器')
    const id=randomUUID()
    this.sessions.set(id,{host,mode,parent,route,state:'idle',cols:100,rows:30,pending:0,inputBytes:0})
    return id
  }
  async prepareJump(id:string){
    const session=this.get(id),revision=session.inputRevision
    if(!session.client||!session.channel||!session.hostKey||session.state!=='connected')throw new Error('请先连接 SSH 终端')
    const uid=await foregroundShellUid(session.client).catch(()=>null)
    if(session.inputRevision!==revision||this.sessions.get(id)!==session||session.state!=='connected')throw new Error('终端状态已变化，请重新输入跳转命令')
    if(!uid||uid==='busy')return ''
    if(session.terminalAccount||session.portLogin||session.firewallCapture||session.operations?.has('apply')||session.operations?.has('softwareInstall'))throw new Error('请等待当前运维操作完成后再跳转')
    this.write(id,'\x03')
    return childRoute(session.host,session.hostKey,session.route)
  }
  async connectThrough(id:string,credentials:Credentials,key:Buffer|undefined,hardware:HardwareIdentity|undefined,check:()=>void){
    const s=this.get(id)
    const sock=s.parent?await forwardSocket(s.parent.client!,s.host.address,s.host.port):undefined
    try{
      check()
      this.connect(id,credentials,key,hardware,sock)
    }catch(error){sock?.destroy();throw error}
  }
  private get(id: string) { const session=this.sessions.get(id); if (!session) throw new Error('会话不存在或已关闭'); return session }
  private state(id:string,state:SessionState,message:string) {
    const session=this.sessions.get(id)
    if(!session)return
    session.state=state
    if(state==='closed'||state==='error')session.logFollow?.controller.abort()
    if(state==='closed'||state==='error'){session.supervisorLogs=undefined;session.operations?.get('supervisorLog')?.abort();session.operations?.get('logs')?.abort();session.operations?.get('performance')?.abort();this.releaseLogin(session);session.portLogin?.cancel();session.accounts?.close();session.terminalAccount?.abort();session.systemProbe?.abort();session.sudoAgent?.close()}
    if(state==='closed'||state==='error'||state==='connected'){
      session.hardware?.cancel()
      session.hardware=undefined
    }
    this.emit({id,type:'state',state,message})
    if(state==='closed'||state==='error')for(const [childId,child] of this.sessions)if(child.parent===session)this.close(childId)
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
  connect(id: string, credentials: Credentials, privateKey?: Buffer, hardware?:HardwareIdentity,sock?:ClientChannel) {
    const s=this.get(id)
    if (s.parent && !sock) throw new Error('上一跳 SSH 会话不可用')
    if (s.client) throw new Error('会话已开始，请创建新会话重连')
    if (s.host.auth === 'key' && !privateKey && !hardware) throw new Error('请选择私钥文件')
    const client = new Client(); s.client=client
    const fail=(message: string) => { if (!this.sessions.has(id) || s.state === 'error' || s.state === 'closed') return; this.state(id,'error',message); client.destroy() }
    s.fail=fail
    let proof:HostProof|undefined
    if(hardware)s.hardware=new FidoAgent(hardware,()=>{
      this.state(id,'authenticating','请输入 YubiKey 的 FIDO2 PIN')
      this.emit({id,type:'fido-pin'})
    },()=>this.state(id,'authenticating',yubikeyTouchPrompt),()=>this.state(id,'authenticating',hardware?.remoteMessage||yubikeyInsertPrompt))
    if(s.hardware && hardware?.remoteLogin){
      const {remoteLogin,publicKey,remoteRoute}=hardware
      s.hardware.login=(data,signal)=>{
        if(!proof||!s.hostKey?.equals(Buffer.from(proof.hostKey,'base64')))throw new Error('无法验证 SSH 握手')
        return remoteLogin({...proof,route:remoteRoute!,username:s.host.username,address:s.host.address,port:s.host.port,mode:s.mode,publicKey},data,signal)
      }
    }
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
        const output = (chunk: Buffer) => {
          if(this.sessions.get(id)!==s||s.state!=='connected')return
          if (chunk.length) {
            const tail = chunk.subarray(-1024).toString('latin1')
            s.promptLine = ((s.promptLine ?? '') + tail).slice(-1024).split('\n').pop()
          }
          for(let i=0;i<chunk.length;i+=32768){const part=chunk.subarray(i,i+32768);s.pending+=part.length;this.emit({id,type:'data',data:part.toString('base64'),bytes:part.length})}
          if(s.pending>262144){channel.pause();channel.stderr.pause()}
        }
        channel.on('data',(chunk:Buffer)=>output(s.firewallCapture?.output(chunk) ?? chunk));channel.stderr.on('data',output)
        channel.on('error',()=>fail('终端通道异常'))
        channel.on('close',()=>{if(s.state!=='error' && s.state!=='closed')this.state(id,'closed','远程终端已退出');client.end()})
        this.detectSystem(id,s)
      }
      if(hardware?.sudo && s.hardware){
        const sudo = new SudoAgent(s.hardware.selectedIdentity,()=>sudoNamespace(s.hostKey!,s.host.username),stage=>this.emit({id,type:'elevation',stage}))
        s.sudoAgent=sudo
        s.hardware.getStream=cb=>sudo.stream(cb)
      }
      const shellOptions = {agentForward:true, env:{}}
      if(s.sudoAgent)client.shell(pty,shellOptions,(error,channel)=>{
        if(error && s.state==='authenticating')client.shell(pty,receiveShell)
        else receiveShell(error,channel)
      })
      else client.shell(pty,receiveShell)
    })
    try {
      let software:SoftwareSudoAgent|undefined
      if (this.elevationKeys && !hardware && privateKey && s.host.auth==='key' && s.mode==='terminal') {
        software=SoftwareSudoAgent.prepare(id,privateKey,credentials.passphrase,this.elevationKeys,
          ()=>s.state==='connected' && s.hostKey ? sudoNamespace(s.hostKey,s.host.username) : undefined,
          requestId=>this.emit({id,type:'software-elevation',requestId}))
        s.sudoAgent=software
      }
      const options:ConnectConfig & {registerAuthCleanup(clear:()=>void):void;onTermDeskHostProof(value:HostProof):void} = {
        onTermDeskHostProof:value=>{proof??=value},
        sock,registerAuthCleanup:clear=>{s.clearAuth=clear},
        host:s.host.address,port:s.host.port,username:s.host.username,authHandler:login.next,
        ...(s.hardware ? {agent:s.hardware} : s.host.auth==='key' ? {privateKey,passphrase:credentials.passphrase,agent:software} : {password:credentials.password}),
        readyTimeout:120000,keepaliveInterval:15000,keepaliveCountMax:3,
        hostVerifier: (key: Buffer, callback: (valid: boolean) => void) => {
          if(this.sessions.get(id)!==s||s.state==='closed'||s.state==='error'){callback(false);return}
          this.state(id,'verifying','正在校验服务器指纹')
          void this.verify(s.host,key,s.parent?` via ${jumpEndpoint(s.parent.host)} (${s.route})`:undefined).then(ok=>{if(!this.sessions.has(id)||s.state==='closed'||s.state==='error'){callback(false);return}if(!ok){fail('已取消服务器身份确认');callback(false);return}s.hostKey=Buffer.from(key);this.state(id,'authenticating','正在进行身份验证');callback(true)}).catch(error=>{fail(error instanceof Error ? error.message : '服务器身份验证失败');callback(false)})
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
  waitingForKey(id:string){
    const session=this.sessions.get(id)
    return !!(session?.hardware?.waitingForKey || session?.portLogin?.agent?.waitingForKey ||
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
    this.state(id,'authenticating','请插入所选 YubiKey')
  }
  // OS session changes must also stop the FIDO helper waiting on a device.
  // Established connections no longer own a login agent.
  cancelHardwareLogin(){
    for(const session of this.sessions.values()){
      if(session.hardware && !session.sudoAgent)session.fail?.('系统已锁定，YubiKey 登录已取消，请重新连接')
    }
  }
  lock(){
    for(const session of this.sessions.values())session.logFollow?.controller.abort()
    for(const session of this.sessions.values()){session.shellRootVerified=false;session.supervisorLogs=undefined;session.operations?.get('supervisorLog')?.abort();session.operations?.get('logs')?.abort();session.operations?.get('performance')?.abort();session.operations?.get('softwareInstall')?.abort();session.operations?.get('applyTuning')?.abort();session.operations?.get('directories')?.abort();session.operations?.get('firewall')?.abort();session.operations?.get('apply')?.abort();session.portLogin?.cancel();session.terminalAccount?.abort();session.sudoAgent?.cancel();session.hardware?.clearPin()}
  }
  write(id: string,data: string) {
    const s=this.get(id);if(s.state!=='connected'||!s.channel)throw new Error('终端尚未连接')
    if (data.includes('\x03')) s.firewallCapture?.interrupt()
    if (data && !/^\x1b\[[IO]$/.test(data)) {
      s.inputRevision = (s.inputRevision ?? 0) + 1
      s.editingInput = !/[\r\n\x03]$/.test(data)
      s.promptLine = ''
    }
    if(s.shellRootVerified && /[\r\n\x03\x04]/.test(data)) {
      s.shellRootVerified=false
      this.emit({id,type:'account-shell-changed'})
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
    if(!session.hostKey || session.state!=='connected')throw new Error('新端口登录会话不可用')
    const selected=accountLoginKeys(ids)
    const identity=isFidoReference(selected[0]) ? this.loginHardware?.(selected) : undefined
    const progress=(stage:ElevationStage)=>this.emit({id,type:'elevation',stage,login:username+'@'+session.host.address+':'+port})
    const agent=identity ? new FidoAgent(identity,()=>progress('pin'),()=>progress('touch'),()=>progress('insert')) : undefined
    const controller=new AbortController()
    session.sudoAgent?.pause()
    const loginHost:Host=existing ? session.host : {...session.host,port,username,auth:'key'}
    let sudo:SudoAgent|SoftwareSudoAgent|undefined
    const verification:NonNullable<Session['portLogin']>={agent,target:loginHost,cancel:()=>{sudo?.cancel();agent?.cancel();controller.abort()}}
    session.portLogin=verification
    try {
      const auth=agent ?? await this.loginSoftware?.(loginHost,selected[0])
      if(!auth)throw new Error('新端口登录凭据不可用')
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
      }:undefined,session.parent?.client)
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
    // Input changes don't invalidate independent reads. A PTY fallback rechecks the prompt.
    if (kind !== 'performance' && kind !== 'supervisorLog' && kind !== 'logs') this.checkTerminalRevision(session,inputRevision)
    return uid
  }
  private async accountSession(id: string) {
    const session = this.get(id)
    if (session.mode !== 'terminal' || session.state !== 'connected' || !session.client) throw new Error('请先连接 SSH 终端')
    const foreground=await this.checkOperationTarget(session)
    const saveRoot = this.saveRotatedRoot
    if (!saveRoot || !this.rootDraft) throw new Error('主机凭据库不可用')
    session.accounts ??= new LinuxAccountOperations((password,login) => saveRoot(session.host,password,login), {
      current:session.host.port,probe:(port,username,key)=>probeSshPort(session.host,port,username,key,session.hostKey!,session.parent?.client),
      login:(port,username,ids,existing,admin)=>this.verifyPortLogin(id,session,port,username,ids,existing,admin),
      verifyAdminSession:()=>this.verifyAdminSession(session),
      migrated:port=>{session.migratedPort=port;session.host={...session.host,port}},
      savePort:async port=>{
        session.terminalAccount?.signal.throwIfAborted()
        if (!this.saveSshPort) throw new Error('主机凭据库不可用')
        await this.saveSshPort(session.host,port)
      }
    },this.rootDraft(id))
    return {operations: session.accounts, client: session.client, foreground}
  }
  async isRootSession(id:string){return isRootSession((await this.accountSession(id)).client)}
  async loginAccountAdminEnabled(id:string) {
    const session=this.get(id)
    if(session.state!=='connected' || !session.client || !session.hostKey) throw new Error('请先连接 SSH 终端')
    const user=session.host.username
    await this.checkOperationTarget(session)
    return loginAccountAdminEnabled(session.client,user,sudoNamespace(session.hostKey,user))
  }
  async terminalAccountRoot(id:string) {
    const session=this.get(id)
    if(session.state!=='connected' || !session.client || !session.channel || session.terminalAccount) throw new Error('当前终端不可用或正在配置账户')
    session.shellRootVerified=false
    const revision=session.inputRevision
    const verified=await terminalIsRoot(session.client)
    this.checkTerminalRevision(session,revision)
    session.shellRootVerified=verified
    return verified
  }
  async listAuthorizedAccountKeys(id:string) {
    const session=this.get(id), {client}=await this.accountSession(id)
    return listAuthorizedAccountKeys(client,session.host.username)
  }
  private async runElevatedAccount<T>(session:Session, client:Client, action:(run:TerminalRunner,hostKey:Buffer)=>Promise<T>) {
    if (!session.channel || !session.hostKey || session.terminalAccount) throw new Error('当前终端不可用或正在配置账户')
    if(!session.shellRootVerified)throw new Error('请先刷新当前终端的 root 权限')
    session.shellRootVerified=false
    const channel=session.channel, revision=session.inputRevision, controller=new AbortController()
    session.terminalAccount=controller
    try {
      const run:TerminalRunner=async (script,portChange)=>{
        controller.signal.throwIfAborted()
        this.checkTerminalRevision(session,revision)
        if (portChange) script=await sshConnectionEnvironment(client,session.migratedPort)+'\n'+script
        return withVerifiedTerminalScript(client,session.host.username,script,controller.signal,async command=>{
          if (!await terminalIsRoot(client)) throw new Error('请回到当前主机的 root 提示符后重试')
          this.checkTerminalRevision(session,revision)
          if (session.editingInput || !atFirewallShellPrompt(session.promptLine ?? ''))
            throw new Error('请先完成或取消当前终端输入，再应用账户配置')
          return runTerminalCommand(channel,controller.signal,command,capture=>{session.firewallCapture=capture},120000,'account')
        })
      }
      return await action(run,session.hostKey)
    } finally {session.firewallCapture=undefined;session.terminalAccount=undefined}
  }
  async configureLoginAccount(id:string, username:string, keys:string[], admin:boolean, change?:import('../shared/linuxAccount').AccountKeyChange) {
    const session=this.get(id)
    const {client}=await this.accountSession(id)
    if(username!==session.host.username || username==='root')
      throw new Error('请在当前 SSH 登录账号的终端配置已有账户')
    const {code,output}=await this.runElevatedAccount(session,client,async (run,hostKey)=>{
      const {users}=await listLinuxUsers(client)
      const user=users.find(item=>item.username===username && item.status==='ok')
      if(!user)throw new Error('请选择当前登录的本地普通账户')
      return run(existingAccountScript(username,String(user.uid),keys,admin,sudoNamespace(hostKey,username),change))
    })
    if (code===20) throw new Error('当前终端已退出 root，请重新提权并刷新')
    if (code===36) throw new Error('公钥或权限配置已变化，请刷新并核对服务器状态')
    if (code===37) throw new Error('请至少保留一把原有的普通登录公钥')
    if (code===38) throw new Error('请先为另一把密钥配置并验证提权权限，再移除最后一把提权密钥')
    if (code===35) throw new Error('DSA 密钥不支持此账户的提权策略')
    if (change && code===31) throw new Error('未能核对账户身份或提权配置，请刷新后重试')
    if (change && code===32) throw new Error('服务器正在处理其他账户操作，请稍后重试')
    if (code!==0 && change) throw new Error('账户变更未全部确认，请刷新并核对 SSH 公钥和提权授权')
    if (code!==0) throw new Error('账户配置未完成：'+(output.slice(-300) || '退出码 '+code))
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
      const inputAtStart=session.inputRevision
      const uid = await this.checkOperationTarget(session,kind)
      controller.signal.throwIfAborted()
      if (kind === 'softwareInventory') {
        const inventory=await runOperation(session.client,kind,undefined,controller.signal)
        if(!inventory.databases?.permissionDenied || uid!=='0' || session.host.username==='root')
          return {...inventory,terminalRoot:uid==='busy'?null:uid==='0'}
      }
      const serviceDetails=kind==='containers'||kind==='logs'||kind==='supervisorServices'||kind==='supervisorLog'||kind==='readSupervisorConfig'
      const promptChanged=()=>session.inputRevision!==inputAtStart || session.editingInput || !atFirewallShellPrompt(session.promptLine??'')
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
          if(session.host.username==='root'||!(error instanceof Error)||!/permission denied|permissionerror|access denied/i.test(error.message))throw error
          // Restricted logs may still require the elevated PTY. Never inject into a busy shell.
          if(logRequest && (uid==='busy'||uid==='0'&&(session.terminalAccount||promptChanged())))return null
          if(uid!=='0')throw error
        }
      }
      if (serviceDetails || serviceChange || kind === 'softwareInventory' || kind === 'nginxOverview' || kind === 'tuning' || kind === 'tuningLimits' || kind === 'applyTuning') {
        const payload = {...(input as object), login:session.host.username}
        if (kind === 'tuning') {
          const info = await runOperation(session.client,kind,payload,controller.signal)
          return {...info,root:uid==='0'}
        }
        if ((serviceChange || kind === 'applyTuning') && uid !== '0') throw new Error(terminalRootRequired)
        const elevated = session.host.username !== 'root' && uid === '0'
          && (serviceDetails || serviceChange || kind === 'softwareInventory' || kind === 'nginxOverview' || kind === 'applyTuning' || Boolean((input as {unit?:string})?.unit))
        if (!elevated) return await runOperation(session.client,kind,payload,controller.signal)
        const channel = session.channel, revision = session.inputRevision
        if (!channel || session.terminalAccount) throw new Error('当前终端正忙，请稍后重试')
        const ensureIdle = () => {
          controller.signal.throwIfAborted()
          this.checkTerminalRevision(session,revision)
          if (session.editingInput || !atFirewallShellPrompt(session.promptLine ?? ''))
            throw new Error('请回到空闲的 root 提示符后重试')
        }
        ensureIdle()
        session.terminalAccount=controller
        try {
          const script = managedTerminalScript(kind,payload)
          const result = await withVerifiedTerminalScript(session.client,session.host.username,script,controller.signal,command=>{
            ensureIdle()
            return runTerminalCommand(channel,controller.signal,command,capture=>{session.firewallCapture=capture},120000,kind.startsWith('nginx')?'nginx':serviceDetails||serviceChange||kind==='softwareInventory'?'software':'tuning')
          })
          if (result.code) throw new Error('远端操作未完成，请刷新后检查实际状态')
          if(kind==='softwareInventory')return {...parseOperationResult<OpsResponse['softwareInventory']>(result.output),terminalRoot:true}
          if(kind==='supervisorServices')return this.supervisorRows(session,parseOperationResult<SupervisorRow[]>(result.output))
          return parseOperationResult<OpsResponse[typeof kind]>(result.output)
        } catch(error) {
          if(logRequest && !controller.signal.aborted && session.state==='connected' && promptChanged())return null
          throw error
        } finally { session.firewallCapture=undefined; session.terminalAccount=undefined }
      }
      if (kind === 'softwareInstall' || kind === 'softwareRemove' || kind === 'dockerDatabase') {
        const requireRoot=(foreground:string)=>{
          if(foreground==='busy')throw new Error('当前终端正在运行其他程序，请回到空闲 Shell 再管理软件')
          if(foreground!=='0')throw new Error(terminalRootRequired)
        }
        requireRoot(uid)
        const client=session.client, revision=session.inputRevision
        const directInstall=kind==='softwareInstall' && session.host.username==='root'
        const ensureIdle=()=>{
          controller.signal.throwIfAborted()
          if(session.state!=='connected'||!session.channel||session.terminalAccount||session.editingInput
            ||session.inputRevision!==revision||!atFirewallShellPrompt(session.promptLine??''))
            throw new Error('请先回到当前终端的空白 Shell 提示符，再提交软件操作')
        }
        if(!directInstall)ensureIdle()
        const submit=async(command:string)=>{
          ensureIdle()
          requireRoot(await foregroundShellUid(client))
          ensureIdle()
          if(kind!=='softwareRemove')
            await waitForInstall(session.channel!,command,value=>this.write(id,value+'\r'),controller.signal)
          else this.write(id,command+'\r')
        }
        if(kind==='dockerDatabase'){
          await submitSoftwareScript(client,databaseActionScript(input as DatabaseAction),submit)
          return {completed:true}
        }
        const product=softwareProduct(input)
        if(kind==='softwareInstall'){
          const catalog=await runOperation(client,'softwareVersions',{product},controller.signal)
          const script=officialInstallScript(reviewedInstall(input as SoftwareSelection,catalog))
          if(directInstall){
            controller.signal.throwIfAborted()
            requireRoot(await this.checkOperationTarget(session))
            this.checkTerminalRevision(session,revision)
            if(session.terminalAccount)throw new Error('当前终端正忙，请稍后重试')
            await runRootInstall(client,script,controller.signal,text=>this.emit({id,type:'software-install-output',text}))
          }else await submitSoftwareScript(client,script,submit)
        }else{
          const inventory=await runOperation(client,'softwareInventory',undefined,controller.signal)
          await submit(removeCommand(input as SoftwareRemoval,inventory))
        }
        return kind==='softwareInstall'?{installed:true}:{submitted:true}
      }
      if (kind === 'apply') {
        const request = input as {enable?:boolean;useTerminal?:boolean}
        const token = request?.enable === true ? randomBytes(32).toString('hex') : undefined
        if (token && !session.hostKey) throw new Error('缺少当前 SSH 主机指纹，无法验证启用后的连接')
        const payload = {...request,token}
        const revision = session.inputRevision
        let result
        if (request?.useTerminal || (token && !await isRootSession(session.client))) {
          if (!session.channel || session.terminalAccount) throw new Error('当前终端正忙，请稍后重试')
          session.terminalAccount=controller
          try {
            if (!await terminalIsRoot(session.client)) throw new Error(terminalRootRequired)
            const checkPrompt=()=>{
              controller.signal.throwIfAborted()
              if (session.editingInput || revision!==session.inputRevision || !atFirewallShellPrompt(session.promptLine ?? ''))
                throw new Error('请回到空白的 root 提示符后重新审查')
            }
            checkPrompt()
            result=await applyInRootTerminal(session.client,session.channel,session.host.username,payload,controller.signal,
              capture=>{session.firewallCapture=capture},checkPrompt,session.migratedPort)
          } finally {session.firewallCapture=undefined;session.terminalAccount=undefined}
        } else {
          result=await runOperation(session.client,'apply',payload,controller.signal)
        }
        if (token && !result.error)
          await confirmFirewallConnection(session.client,session.host,session.hostKey!,token,controller.signal,session.parent?.client)
        return result
      }
      if (kind === 'directories') {
        const client = session.client, channel = session.channel, signal = controller.signal
        const revision = session.inputRevision
        const idle = () => !session.editingInput && session.inputRevision === revision && atFirewallShellPrompt(session.promptLine ?? '')
        if (channel && session.host.username !== 'root' && !session.terminalAccount && idle()
          && await terminalIsRoot(client).catch(() => false)) {
          signal.throwIfAborted()
          if (session.terminalAccount || !idle()) throw new Error('请回到空闲的 root 提示符后重新扫描')
          session.terminalAccount = controller
          try {
            const script = directoryScanScript(input)
            const result = await withVerifiedTerminalScript(client,session.host.username,script,signal,command => {
              if (!idle()) throw new Error('终端输入已变化，请重新扫描')
              return runTerminalCommand(channel,signal,command,capture => { session.firewallCapture = capture },120000,'scan')
            })
            if (result.code === 20) throw new Error('当前终端已退出 root，请重新扫描')
            if (result.code) throw new Error('目录扫描未完成，请检查远端环境后重试')
            return parseOperationResult<OpsResponse['directories']>(result.output)
          } finally { session.firewallCapture = undefined; session.terminalAccount = undefined }
        }
        try { return await runOperation(client,kind,input,signal) }
        catch (error) {
          if (session.host.username !== 'root' && error instanceof Error && error.message.includes('Permission denied'))
            throw new Error('SSH 登录账户无权读取部分目录。请在当前终端切换到 root，回到空闲提示符后重新扫描。')
          throw error
        }
      }
      if (kind !== 'firewall') return await runOperation(session.client,kind,input,controller.signal)
      const inputRevision = session.inputRevision
      const info = await runOperation(session.client,'firewall',undefined,controller.signal)
      if (!info.terminalOnly || (input as {useTerminal?:boolean})?.useTerminal !== true) return info
      controller.signal.throwIfAborted()
      const channel = session.channel
      if (!channel || session.terminalAccount) throw new Error('当前终端正忙，请稍后刷新')
      session.terminalAccount = controller
      try {
        if (!await terminalIsRoot(session.client)) return info
        if (session.editingInput) throw new Error('请先完成或取消当前输入，再刷新防火墙')
        if (session.inputRevision !== inputRevision || !atFirewallShellPrompt(session.promptLine ?? ''))
          throw new Error('当前终端正在使用或无法识别 Shell 提示符，请稍后刷新')
        const status = await readTerminalFirewall(channel,controller.signal,info.manager,capture=>{
          session.firewallCapture=capture
        })
        if (info.manager === 'firewalld') {
          const offline=status.startsWith('TD_OFFLINE\n')
          const [zoneData, policies] = status.replace(/^TD_OFFLINE\n/,'').split('\nTD_POLICIES')
          const [zoneStatus, zones] = zoneData.split('\nTD_ZONES\n')
          return {...info,status:zoneStatus,zoneStatus:zones,policies:policies?.trim(),active:!offline && !!zoneStatus,zone:zoneStatus.split(/\s+/)[0] || undefined}
        }
        return {...info,status,active:status.startsWith('Status: active')}
      } finally { session.firewallCapture=undefined; session.terminalAccount = undefined }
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
    if (directRoot) return removeLinuxUser(client,user)
    if (!session.channel || session.terminalAccount) throw new Error('当前终端不可用或正在处理账户')
    const revision=session.inputRevision, controller=new AbortController()
    session.terminalAccount=controller
    session.shellRootVerified=false
    try {
      if (!await terminalIsRoot(client)) throw new Error(terminalRootRequired)
      controller.signal.throwIfAborted()
      const code=await runTerminalAccountScript(client,session.channel,session.host.username,terminalCleanupScript(user),
        controller.signal,()=>this.emit({id,type:'cleanup-command-ready'}),()=>this.checkTerminalRevision(session,revision))
      checkCleanupResult(code)
    } finally {session.terminalAccount=undefined}
  }
  private async verifyAdminSession(target:Session) {
    for(const other of this.sessions.values()){
      if(!other.client || other.mode!=='terminal' || other.state!=='connected' || !other.hostKey?.equals(target.hostKey!) ||
        other.route!==target.route || other.host.address!==target.host.address || other.host.port!==target.host.port || other.host.username==='root')continue
      if(!await isRootSession(other.client) && await this.checkOperationTarget(other)==='0')return
    }
    throw new Error('请先在本窗口用普通账号登录同一主机并提权到 root，保留该会话后再限制 root 登录')
  }
  async initializationUsed(id:string){
    const session=this.get(id)
    const client=session.client
    if(session.state!=='connected'||!client||session.mode!=='terminal')throw new Error('请先连接 SSH 终端')
    return initializationUsed(script=>execute(client,'exec /bin/sh -s',Buffer.from(script),128,5000))
  }
  async rootLoginPolicy(id:string){
    const {client,foreground}=await this.accountSession(id)
    const session=this.get(id)
    if(!session.shellRootVerified || foreground!=='0')throw new Error(terminalRootRequired)
    if(await isRootSession(client))return rootLoginPolicy(script=>execute(client,script,Buffer.alloc(0)),undefined,session.migratedPort)
    return this.runElevatedAccount(session,client,run=>rootLoginPolicy(run))
  }
  async createAccount(id: string, input: LinuxAccountInput, publicKeys: string[]) {
    const {operations, client, foreground} = await this.accountSession(id)
    const session=this.get(id)
    if (!session.shellRootVerified || foreground!=='0') throw new Error(terminalRootRequired)
    if (input.mode==='terminal' && input.username===session.host.username) throw new Error('新用户名不能与当前登录账户相同')
    if ((input.mode==='port'||input.mode==='maintenance') && input.username!==session.host.username) throw new Error('请使用当前登录账户验证新端口')
    const create=(run?:TerminalRunner)=>{
      const apply=()=>operations.create(client,input,publicKeys,sudoNamespace(session.hostKey!,input.username),run)
      if(input.mode===undefined || input.mode==='initialize'||('oneClick' in input && input.oneClick)){
        return operations.initializeOnce(run??(script=>execute(client,'exec /bin/sh -s',Buffer.from(script))),apply)
      }
      return apply()
    }
    if (input.mode!=='terminal' && !session.migratedPort && await isRootSession(client)) {
      if (!session.shellRootVerified) throw new Error(terminalRootRequired)
      return create()
    }
    return this.runTerminalMigration(session,client,create)
  }
  private async runTerminalMigration(session:Session,client:Client,action:(run:TerminalRunner)=>Promise<LinuxAccountResult>) {
    return this.runElevatedAccount(session,client,action)
  }
  async enableAccountSu(id: string, username: string) {
    const {operations, client} = await this.accountSession(id)
    return operations.enableSu(client, username, sudoNamespace(this.get(id).hostKey!, username))
  }
  async retryAccountKey(id: string, username: string, rootPassword: string, port?:number) {
    const {operations, client, foreground} = await this.accountSession(id)
    const session=this.get(id)
    if (!session.shellRootVerified || foreground!=='0') throw new Error(terminalRootRequired)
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
