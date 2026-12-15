import { app, dialog, type BrowserWindow } from 'electron'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConnectConfig } from 'ssh2'
import type { Host } from '../shared/model'
import { rdpKeysDocument, parseRdpKeyProfiles, validKeyProfile, type RdpKeyLogin, type RdpKeyProfile } from '../shared/rdpKeys'
import { gatewayIdentity, gatewayTunnel, directPortBlocked, readGatewayFingerprint } from './rdpGateway'
import { FidoAgent, type HardwareIdentity } from './fidoAgent'
import type { StoredResidentCredential } from './fidoCredentials'
import type { DocumentStore } from './workspaceDatabase'
import type { Vault } from './vault'
import type { RdpRuntime } from './rdp'

type Tunnel = Awaited<ReturnType<typeof gatewayTunnel>>
interface Connection {host:Host; tunnel?:Tunnel; keyId?:string; installerDir?:string}
const endpoint = (h:Host) => gatewayIdentity(h.address,h.port,h.username,h.domain)
export class RdpKeySessions {
  private sessions = new Map<string,Connection>()
  private pending = new Set<AbortController>()
  constructor(private store:DocumentStore, private vault:Vault, private window:BrowserWindow,
    private hardware:(key:StoredResidentCredential)=>HardwareIdentity,
    private confirmGateway:(address:string,port:number,fingerprint:string,previous?:string)=>Promise<boolean>) {}

  private profiles() { return parseRdpKeyProfiles(this.store.read(rdpKeysDocument) ?? '{}') }
  profile(host:Host) { return this.profiles()[endpoint(host)] ?? null }
  private save(host:Host,profile:RdpKeyProfile) {
    this.store.write(rdpKeysDocument,JSON.stringify({...this.profiles(),[endpoint(host)]:profile}))
  }
  private connected(runtime:RdpRuntime,id:string) {
    const record=this.sessions.get(id)
    if (!record || !runtime.invoke('connected',id)) throw new Error('请先连接远程桌面')
    return record
  }
  async setup(runtime:RdpRuntime,id:string,port:number,ids:string[],delivery:'send'|'save'|'apply',closePassword:boolean,guard:()=>void) {
    const record=this.connected(runtime,id)
    if (typeof closePassword!=='boolean' || !['send','save','apply'].includes(delivery) || !validKeyProfile({port,ids}) || port===record.host.port) throw new Error('请选择登录密钥，并填写独立的网关端口')
    const previous=this.profile(record.host)
    const idsToKeep=[...new Set([...(previous?.ids??[]),...ids])]
    if (!validKeyProfile({port,ids:idsToKeep})) throw new Error('每台主机最多允许 64 把密钥')
    const keys=(await this.vault.rdpGatewayKeys(ids)).map(entry=>entry.publicKey)
    guard();this.connected(runtime,id)
    if (delivery==='apply') {
      if(!record.tunnel || !previous) throw new Error('请先使用密钥连接')
      await record.tunnel.configure(port,keys)
      guard();this.connected(runtime,id)
      const latest=this.profile(record.host)??previous
      const previousPort=port===latest.port?latest.previousPort:latest.port
      this.save(record.host,{...latest,port,previousPort,ids:[...new Set([...latest.ids,...ids])],closeAfterLogin:closePassword})
      return true
    }
    if (previous?.previousPort) throw new Error('请先使用新安全端口完成连接，再更新网关')
    if ((record.tunnel || previous?.fingerprint) && previous?.port!==port) throw new Error('已配置的网关请先通过当前安全端口连接，再应用端口更改')
    const dir=app.isPackaged?join(process.resourcesPath,'rdp','gateway'):join(app.getAppPath(),'native','rdp-gateway')
    const [binary,template]=await Promise.all([readFile(join(dir,'TermDeskGateway.exe')),readFile(join(dir,'setup.ps1'),'utf8')])
    guard()
    const script=template.replace('__PUBLIC_KEYS__',Buffer.from(JSON.stringify(keys)).toString('base64')).replace('__GATEWAY_PORT__',String(port)).replace('__GATEWAY_BINARY__',binary.toString('base64'))
    if(delivery==='save'){
      const target=await dialog.showSaveDialog(this.window,{title:'保存 Windows 网关安装脚本',defaultPath:'Setup-TermDeskGateway.ps1',filters:[{name:'PowerShell',extensions:['ps1']}]})
      if(target.canceled||!target.filePath)return false
      guard();this.connected(runtime,id)
      await writeFile(target.filePath,'\uFEFF'+script,{mode:0o600})
    }else{
      const directory=await mkdtemp(join(app.getPath('temp'),'termdesk-rdp-setup-'))
      try{
        const path=join(directory,'Setup-TermDeskGateway.ps1')
        await writeFile(path,'\uFEFF'+script,{mode:0o600})
        guard();this.connected(runtime,id)
        await runtime.invoke('send-local-files',{id,paths:[path]})
        guard();this.connected(runtime,id)
      }catch(error){await rm(directory,{recursive:true,force:true});throw error}
      if(record.installerDir)void rm(record.installerDir,{recursive:true,force:true}).catch(()=>{})
      record.installerDir=directory
    }
    guard();this.connected(runtime,id)
    if(JSON.stringify(previous)!==JSON.stringify(this.profile(record.host))) throw new Error('其他会话已更改安全登录设置，请重新打开配置')
    this.save(record.host,{...(previous?.port===port?previous:{}),port,ids:idsToKeep,closeAfterLogin:closePassword})
    return true
  }
  async connect(runtime:RdpRuntime,host:Host,request:Record<string,unknown>,login:RdpKeyLogin|undefined,guard:()=>void) {
    const controller=new AbortController()
    this.pending.add(controller)
    let tunnel:Tunnel|undefined, agent:FidoAgent|undefined
    try {
      if(login){
        const profile=this.profile(host)
        if(!profile || !profile.ids.includes(login.id))throw new Error('请选择此主机已配置的密钥')
        const port=login.port??profile.port
        if(port!==profile.port && port!==profile.previousPort) throw new Error('请选择已配置的网关端口')
        const fingerprint=await readGatewayFingerprint(host.address,port,controller.signal)
        guard();controller.signal.throwIfAborted()
        if(fingerprint!==profile.fingerprint && !await this.confirmGateway(host.address,port,fingerprint,profile.fingerprint)) {
          throw new Error('已取消信任网关')
        }
        const currentProfile=()=>{
          guard();controller.signal.throwIfAborted()
          const current=this.profile(host)
          if(!current || current.port!==profile.port || (port!==current.port && port!==current.previousPort) ||
            !current.ids.includes(login.id) || (current.fingerprint!==profile.fingerprint && current.fingerprint!==fingerprint)) {
            throw new Error('网关配置已更改，请重新连接')
          }
          return current
        }
        currentProfile()
        const [entry]=await this.vault.rdpGatewayKeys([login.id],true)
        guard()
        let auth:ConnectConfig
        if(entry.hardware){
          let pin=login.pin
          if(pin!==undefined && (typeof pin!=='string'||Buffer.byteLength(pin)>63))throw new Error('FIDO2 PIN 无效')
          if(!entry.hardware.handle)throw new Error('请先在密钥管理中重新读取这把 YubiKey')
          if(entry.hardware.requiresPin&&!pin)throw new Error('这把 YubiKey 需要 PIN')
          const identity=this.hardware(entry.hardware)
          agent=new FidoAgent(identity,()=>{
            if(pin)agent!.submitPin(pin)
            else controller.abort(new Error('这把 YubiKey 需要 PIN，请重新连接'))
          },()=>{},()=>{})
          auth={agent,authHandler:(methods,partial)=>agent!.nextAuthentication(methods,partial)}
          try { tunnel=await gatewayTunnel(host.address,port,fingerprint,auth,controller.signal) }
          finally {pin=undefined}
        }else{
          auth={privateKey:entry.privateKey,passphrase:entry.passphrase,authHandler:['publickey']}
          try { tunnel=await gatewayTunnel(host.address,port,fingerprint,auth,controller.signal) }
          finally {auth.privateKey=undefined;auth.passphrase=undefined}
        }
        const latest=currentProfile()
        if(latest.fingerprint!==fingerprint)this.save(host,{...latest,fingerprint})
      }
      guard();controller.signal.throwIfAborted()
      const result=runtime.invoke(tunnel?'connect-gateway':'connect',{...request,...(tunnel?{gatewayPort:tunnel.port}:{})})
      this.sessions.set(result.id,{host,tunnel,keyId:login?.id})
      tunnel=undefined
      return result
    } catch(error) { controller.signal.throwIfAborted();throw error }
    finally { agent?.cancel();this.pending.delete(controller);tunnel?.close() }
  }
  async status(runtime:RdpRuntime,id:string,guard:()=>void) {
    const {host,tunnel,keyId}=this.connected(runtime,id)
    const result={keyed:!!tunnel,closed:false,port:tunnel?.gatewayPort??host.port,notice:'',error:''}
    if(!tunnel)return result
    try {
      let profile=this.profile(host)
      if(profile?.port===tunnel.gatewayPort && keyId && profile.ids.includes(keyId) && profile.lastLoginKey!==keyId) {
        this.save(host,{...profile,lastLoginKey:keyId})
      }
      if(profile?.port===tunnel.gatewayPort && profile.previousPort) {
        guard()
        await tunnel.confirmPort()
        guard();this.connected(runtime,id)
        profile=this.profile(host)
        if(profile?.port===tunnel.gatewayPort)this.save(host,{...profile,previousPort:undefined})
      }
      profile=this.profile(host)
      if(profile?.port===tunnel.gatewayPort && profile.closeAfterLogin) {
        await this.restrict(runtime,id,guard)
        guard();this.connected(runtime,id)
        const current=this.profile(host)
        if(current?.port===profile.port)this.save(host,{...current,closeAfterLogin:false})
        result.closed=true
        result.notice='已验证密钥连接，原 RDP 端口的密码直连已关闭'
      } else {
        result.closed=await tunnel.policy(false) && await directPortBlocked(host.address,host.port)
      }
    } catch(error) { result.error=error instanceof Error?error.message:'无法核实远端安全登录设置' }
    return result
  }
  async restrict(runtime:RdpRuntime,id:string,guard:()=>void) {
    const {host,tunnel}=this.connected(runtime,id)
    if(!tunnel)throw new Error('请先使用所选密钥重新连接')
    guard()
    if(!await tunnel.policy(true) || !await directPortBlocked(host.address,host.port))
      throw new Error('未能确认密码直连已关闭，请检查服务器防火墙和端口映射')
  }
  end(id:string){
    const session=this.sessions.get(id)
    session?.tunnel?.close()
    if(session?.installerDir)void rm(session.installerDir,{recursive:true,force:true}).catch(()=>{})
    this.sessions.delete(id)
  }
  cancelPending(){for(const c of this.pending)c.abort(new Error('连接已取消'))}
  dispose(){this.cancelPending();for(const id of this.sessions.keys())this.end(id)}
}
