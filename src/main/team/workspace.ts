import type {BrowserWindow} from 'electron'
import type {Vault} from '../vault'
import type {TeamLocalInput} from '../../shared/team'
import type {StoredResidentCredential} from '../fidoCredentials'
import {prepareLocal,type HardwareLogin,type LocalLogin} from './localLogin'
import type {TeamEvent,TeamCredentials,TeamLoginPolicy,TeamFileRequest,TeamSnapshot} from '../../shared/team'
import type {TeamProfiles} from './profiles'
import {TeamClient,teamOrigin} from './api'
import {TeamTerminal,validID} from './gateway'
import {authenticate,loginPolicy} from './login'
import {closeTeamSession,fetchTeamInfo} from './tls'
import {confirmNoise,openChannel} from './channel'
import {signTeam,withTeamSignature} from './signer'
import {saveOriginal} from './operations'
import {ModeWatch} from './mode'

export class TeamWorkspace {
  private current?:{client:TeamClient;profile?:{id:string;instance:string;user:string};pending?:TeamLoginPolicy;instance?:string;web?:Electron.Session;channel?:Awaited<ReturnType<typeof openChannel>>;expiry?:ReturnType<typeof setTimeout>;heartbeat?:ReturnType<typeof setInterval>}
  private terminals=new Map<string,TeamTerminal>()
  private readonly modes:ModeWatch
  private changing=false
  private signing?:AbortController
  constructor(private parent:BrowserWindow,private emit:(event:TeamEvent)=>void,private vault?:()=>Vault,private store?:TeamProfiles,
    private hardwareLogin?:(entry:StoredResidentCredential,target:string,signal:AbortSignal)=>Promise<HardwareLogin>){
    this.modes=new ModeWatch(emit,()=>this.signing?.abort())
  }
  private get client(){
    if(!this.current||this.current.pending||this.changing)throw new Error('请先完成团队登录')
    return this.current.client
  }
  private get records(){
    if(!this.store)throw Error('本机工作区数据库不可用')
    return this.store
  }
  profiles(){return {items:this.records.list(),hasSession:!!this.current}}
  renameProfile(id:string,note:string){return this.records.rename(id,note)}
  removeProfile(id:string){return this.records.remove(id)}
  login(input:string){
    return this.begin(teamOrigin(input))
  }
  async enterProfile(id:string,manual=false){
    const {address,instance,user}=this.records.get(id)
    // The workspace view can be recreated while this window still owns the session.
    const active=this.current
    if(active&&!manual&&!this.changing&&!this.signing&&active.client.origin===address&&active.instance===instance){
      if(active.pending){
        if(active.profile?.id===id&&active.profile.user===user)return active.pending
      }else if(active.client.active.me.user_id===user){
        return {...await this.refresh(),resumed:true}
      }
    }
    const result=await this.begin(address,{id,instance,user})
    if(!('mode' in result)||result.mode!=='account'||manual)return result
    try{
      // Resolve the password only after TLS, instance and login policy checks.
      const saved=this.records.get(id)
      if(saved.address!==address||saved.instance!==instance||saved.user!==user)throw Error('工作区已变更，请重新选择')
      if(!saved.password)return result
      return await this.authenticate(result.id,{method:'password',user,password:saved.password})
    }catch(error){
      if(this.current?.pending?.id===result.id)await this.logout()
      throw error
    }
  }
  private async begin(origin:string,profile?:{id:string;instance:string;user:string}){
    if(this.changing||this.signing)throw new Error('团队操作正在进行，请稍后重试')
    if(this.current)throw new Error('请先在工作区列表退出当前团队')
    let web:Electron.Session|undefined
    let ready=false
    let channel:Awaited<ReturnType<typeof openChannel>>|undefined
    const expired=()=>{if(this.current?.client===client)void this.logout()}
    const client:TeamClient=new TeamClient(origin,(url,init)=>{
      if(!ready||!web)throw new Error('未建立团队连接')
      return channel?channel.send(url,init):web.fetch(url,init)
    },expired)
    this.current={client,profile}
    this.changing=true
    try{
      const connection=await fetchTeamInfo(this.parent,origin,client.signal)
      if(client.signal.aborted){await closeTeamSession(connection.web);client.signal.throwIfAborted()}
      web=this.current.web=connection.web
      const pin=await confirmNoise(this.parent,connection.info,origin,client.signal)
      client.signal.throwIfAborted()
      this.current.instance=(connection.info as {instance:string}).instance
      if(profile&&profile.instance!==this.current.instance)throw Error('团队实例已变化，请重新添加工作区')
      if(pin){
        channel=await openChannel(this.parent,origin,pin.identity,connection.tls,client.publicKey,client.signal,expired)
        if(client.signal.aborted){channel.close();client.signal.throwIfAborted()}
        this.current.channel=channel
        pin.save?.()
      }else{
        const policy=await loginPolicy(web,origin,client.signal)
        client.signal.throwIfAborted()
        ready=true
        this.current.pending=policy
        this.current.expiry=setTimeout(expired,10*60*1000)
        return policy
      }
      ready=true
      return await this.finishLogin(client)
    }catch(error){
      if(this.current?.client===client)await this.logout()
      if(error instanceof Error&&error.message.includes('ERR_CERT_AUTHORITY_INVALID')){
        throw new Error('未能验证 OpsDesk 服务器的 HTTPS 证书，请向管理员核对签发机构并配置证书信任。')
      }
      throw error
    }finally{this.changing=false}
  }
  async authenticate(id:string,input:TeamCredentials){
    const active=this.current
    if(!active?.pending||!active.web||active.pending.id!==id||this.changing)throw Error('请重新开始团队登录')
    const {client,web,pending}=active
    if(active.profile&&input?.method==='password'&&input.user?.trim()!==active.profile.user)throw Error('请使用所选工作区的账号')
    this.changing=true
    try{
      const next=await authenticate(this.parent,web,client.origin,client.signal,pending,input)
      client.signal.throwIfAborted()
      if(next){
        active.pending=next
        if(pending.binding&&!next.binding&&active.instance){
          try{this.store?.forgetPassword(client.origin,active.instance,pending.binding)}
          catch{next.saveFailed=true}
        }
        return next
      }
      active.pending=undefined
      clearTimeout(active.expiry)
      try{return await this.finishLogin(client,input)}
      catch(error){
        if(this.current===active)await this.logout()
        throw error
      }
    }finally{this.changing=false}
  }
  private async finishLogin(client:TeamClient,input?:TeamCredentials){
    const expired=()=>{if(this.current?.client===client)void this.logout()}
    const snapshot:TeamSnapshot=await client.load()
    client.signal.throwIfAborted()
    const active=this.current
    if(active?.client!==client)throw Error('已取消团队登录')
    const user=snapshot.me.user_id
    if((active.profile&&active.profile.user!==user)||(input?.method==='password'&&input.user.trim()!==user))
      throw Error('登录账号与工作区不匹配，请重新选择')
    if(active.instance){
      try{
        this.records.save(client.origin,active.instance,user,input?.method==='password'?input.password:undefined,active.profile?.id)
      }catch{snapshot.saveFailed=true}
    }
    // Keep the WSS tunnel alive and notice server-side revocation even on an idle desktop.
    active.heartbeat=setInterval(()=>{if(!this.changing)void client.checkConnection().catch(expired)},30000)
    active.expiry=setTimeout(expired,Math.min(2147483647,Math.max(1,Date.parse(snapshot.me.expires_at)-Date.now())))
    return snapshot
  }
  async refresh(){
    const client=this.client
    if(this.signing)throw new Error('请先结束签署')
    this.changing=true
    try{
      return await client.load()
    }finally{this.changing=false}
  }
  async logout(){
    this.signing?.abort()
    const active=this.current
    if(!active)return true
    this.current=undefined
    active.client.stop()
    clearTimeout(active.expiry)
    clearInterval(active.heartbeat)
    for(const terminal of this.terminals.values())terminal.close()
    this.emit({type:'logout'})
    const modesClosed=await this.modes.closeAll()
    const end=active.pending?.binding?active.client.cancelBinding():active.client.logout()
    const confirmed=await end.then(()=>true,()=>false)
    active.channel?.close()
    if(active.web)await closeTeamSession(active.web)
    return confirmed&&modesClosed
  }
  async connect(id:string,grantId:string,cols:number,rows:number,input?:TeamLocalInput){
    if(!validID(id)||this.terminals.has(id)||this.terminals.size>=8)throw new Error('连接编号无效或已达到 8 个团队会话上限')
    const client=this.client
    const key=client.sshPrivate()
    const terminal=new TeamTerminal(id,this.emit,()=>this.terminals.delete(id),this.parent)
    this.terminals.set(id,terminal)
    let local:LocalLogin|undefined
    try{
      const snapshot=client.active
      const current=client.target(grantId)
      if(!current)throw Error('授权已失效，请刷新后重试')
      let material:Parameters<typeof prepareLocal>[2]|undefined
      if(current?.local){
        if(!input)throw Error('请重新选择本地凭据')
        if(input.method==='vault'&&this.vault){
          const entry=await this.vault().resolveTeamCredential(current.username,input.id,input.revision,current.action==='rdp.connect')
          client.signal.throwIfAborted()
          terminal.signal.throwIfAborted()
          const target=current.username+'@'+current.local.address+' · '+current.local.port
          if(entry.hardware){
            if(!this.hardwareLogin)throw Error('当前窗口无法使用 YubiKey')
            material={hardware:await this.hardwareLogin(entry.hardware,target,terminal.signal)}
          }else{
            const {dialog}=await import('electron')
            const {response}=await dialog.showMessageBox(this.parent,{type:'question',buttons:['取消','使用凭据'],defaultId:0,cancelId:0,
              message:'使用本机凭据「'+entry.name+'」连接团队主机？',
              detail:target+
                (entry.privateKey?'\n私钥留在本机，仅签署本次 SSH 登录。':'\n密码通过加密通道交给团队连接服务，仅用于本次登录。')})
            if(response!==1)throw Error('已取消使用本机凭据')
            material=entry
          }
        }else if(input.method==='password')material={password:input.password}
        else if(input.method==='key')material={privateKey:input.privateKey,passphrase:input.passphrase}
        else throw Error('请选择本地凭据')
        input=undefined
        client.signal.throwIfAborted()
        if(this.terminals.get(id)!==terminal||client.active!==snapshot)throw Error('连接已取消或授权已更新')
      }else if(input)throw Error('该授权不允许使用本地凭据')
      const {ticket,gateway,grant}=await client.ticket(grantId)
      client.signal.throwIfAborted()
      if(this.terminals.get(id)!==terminal||client.active!==snapshot)throw Error('连接已取消或授权已更新')
      if(material&&grant.local){
        const host_key=grant.local.host_key||ticket.target_host_key
        if(!host_key||!/^SHA256:[A-Za-z0-9+/]{43}$/.test(host_key))throw Error('缺少有效的目标主机指纹')
        local=prepareLocal({...grant,local:{...grant.local,host_key}},ticket.session_id,material)
        material=undefined
      }
      await terminal.connect(ticket,gateway,key,cols,rows,grant,undefined,local)
    }catch(error){
      terminal.close()
      throw error
    }
    finally{local?.clear();key.fill(0)}
  }
  write(id:string,data:string){this.terminals.get(id)?.write(data)}
  resize(id:string,cols:number,rows:number){this.terminals.get(id)?.resize(cols,rows)}
  close(id:string){this.terminals.get(id)?.close()}
  private terminal(id:string){
    const terminal=this.terminals.get(id)
    if(!terminal)throw Error('团队会话已关闭')
    return terminal
  }
  history(id:string){return this.terminal(id).tools().history()}
  performance(id:string){return this.terminal(id).tools().performance()}
  file(id:string,request:TeamFileRequest){return this.terminal(id).file(request)}
  rdp(id:string,instruction:string[]){return this.terminal(id).rdp(instruction)}
  saveDesktopFile(id:string,name:string,type:string,data:Uint8Array){return this.terminal(id).saveDesktopFile(name,type,data)}
  private async hardware<T>(operation:(signal:AbortSignal)=>Promise<T>){
    if(this.signing||this.changing||this.current?.pending)throw new Error('已有团队操作正在进行')
    const controller=this.signing=new AbortController()
    try{
      const result=await operation(controller.signal)
      controller.signal.throwIfAborted()
      return result
    }finally{this.signing=undefined}
  }
  sign(payload:string){
    const client=this.client
    const instance=this.current?.instance||''
    return this.hardware(async signal=>{
      const me=client.active.me
      const piv=await client.verifiedPiv(instance)
      const envelope=await signTeam(this.parent,me,client.origin,payload,signal,{flow:'identity',instance})
      if(piv&&!await client.verifiedPiv(instance))throw Error('无法确认原 PIV 登录，未返回签署结果')
      return envelope
    })
  }
  async plans(){
    const plans=await this.client.plans()
    this.modes.reconcile(plans)
    return plans
  }
  async stopPlan(id:string){
    if(this.signing)throw Error('请先结束签署')
    const next=await this.client.stopPlan(id)
    this.modes.reconcile([next])
    return next
  }
  signPlan(id:string){
    const client=this.client
    return this.hardware(async signal=>{
      const {plan,payload,digest}=await client.preparePlan(id)
      signal.throwIfAborted()
      const me=client.active.me
      const deadline=Math.min(Date.parse(plan.sign_before),Date.parse(plan.expires_at),Date.parse(me.expires_at))
      const active=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,Math.min(90000,deadline-Date.now())))])
      return withTeamSignature(this.parent,me,client.origin,payload,active,{
        flow:'operation',planId:id,digest,action:plan.action,excludeKey:me.user_id!==plan.user_id?plan.operator_key:undefined
      },async (envelope,copy)=>{
        active.throwIfAborted()
        copy?.signal.throwIfAborted()
        if(me.user_id!==plan.user_id&&plan.operator_key===envelope.key_id)throw Error('复核必须使用另一把已登记钥匙')
        const open=plan.purpose==='mode.open'&&me.user_id===plan.user_id
        if(open)await this.modes.protect(client,plan,envelope.key_id)
        try{
          if(active.aborted||Date.now()>=deadline||client.active.me!==me)throw Error('签署已失效，请重新核对')
          const next=await client.submitPlan(id,envelope)
          if((me.user_id===plan.user_id?next.operator_key:next.reviewer_key)!==envelope.key_id)throw Error('签署确认与本次钥匙不匹配')
          this.modes.reconcile([next])
          if(!copy)return next
          const local_copy=await saveOriginal(copy,client,me,{plan,payload,digest},next,envelope.key_id)
          return {...next,local_copy}
        }catch(error){
          if(open){
            // A dropped reply might hide a successful submission.
            const sent=await client.closeMode(id,me.org_id).then(()=>true,()=>false)
            if(sent)this.modes.forget(id)
            else throw Error('模式签署结果和关闭状态待核实，请立即查验主机记录')
          }
          throw error
        }
      })
    })
  }
}
